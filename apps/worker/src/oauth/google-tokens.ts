import { and, eq, oauthAccounts, type Database } from '@trackport/db';
import { failures } from '../errors.js';
import { tokenContext, type TokenCipher } from './token-cipher.js';

/** Enough to create playlists and add videos; asked for only when the user first exports */
export const YOUTUBE_SCOPE = 'https://www.googleapis.com/auth/youtube';

const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke';
/** Refresh a little early so a token never expires halfway through a request */
const EXPIRY_SLACK_MS = 60_000;

export interface GrantedTokens {
  accessToken: string;
  /** Google sends one only with prompt=consent; null keeps the stored one */
  refreshToken: string | null;
  expiresInS: number | null;
  scopes: string[];
}

export interface GoogleClientCredentials {
  clientId: string;
  clientSecret: string;
}

/** Gives the export a valid access token for one user; refreshes it when needed */
export interface AccessTokenSource {
  accessToken(userId: string, opts?: { forceRefresh?: boolean }): Promise<string>;
}

export const GOOGLE_TOKENS = Symbol.for('trackport.google-tokens');

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
}

/**
 * Google OAuth tokens in oauth_accounts, encrypted with AES-GCM (see TokenCipher). The api
 * writes them after incremental authorization; the export worker reads and refreshes them.
 */
export class GoogleTokenStore implements AccessTokenSource {
  constructor(
    private readonly db: Database,
    private readonly cipher: TokenCipher,
    private readonly credentials: GoogleClientCredentials,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async save(userId: string, googleSub: string, tokens: GrantedTokens): Promise<void> {
    const values = {
      accessTokenEnc: this.cipher.encrypt(
        tokens.accessToken,
        tokenContext(userId, 'google', 'access'),
      ),
      expiresAt: tokens.expiresInS ? new Date(Date.now() + tokens.expiresInS * 1000) : null,
      scopes: tokens.scopes,
      ...(tokens.refreshToken && {
        refreshTokenEnc: this.cipher.encrypt(
          tokens.refreshToken,
          tokenContext(userId, 'google', 'refresh'),
        ),
      }),
    };
    await this.db
      .insert(oauthAccounts)
      .values({ userId, provider: 'google', providerAccountId: googleSub, ...values })
      .onConflictDoUpdate({
        target: [oauthAccounts.userId, oauthAccounts.provider],
        set: { providerAccountId: googleSub, ...values },
      });
  }

  async hasYouTube(userId: string): Promise<boolean> {
    const row = await this.row(userId);
    if (!row?.refreshTokenEnc || !row.scopes.includes(YOUTUBE_SCOPE)) return false;
    // A token the current key cannot open is as good as none: show "connect" instead of
    // "connected" and let the user grant again
    return (await this.open(userId, row.refreshTokenEnc, 'refresh')) !== null;
  }

  async accessToken(userId: string, opts: { forceRefresh?: boolean } = {}): Promise<string> {
    const row = await this.row(userId);
    if (!row?.refreshTokenEnc || !row.scopes.includes(YOUTUBE_SCOPE)) {
      throw failures.youtubeReauthorize();
    }
    const fresh =
      row.accessTokenEnc && row.expiresAt && row.expiresAt.getTime() - EXPIRY_SLACK_MS > Date.now();
    if (fresh && !opts.forceRefresh) {
      const access = await this.open(userId, row.accessTokenEnc!, 'access');
      if (access !== null) return access;
    }
    const refreshToken = await this.open(userId, row.refreshTokenEnc, 'refresh');
    if (refreshToken === null) throw failures.youtubeReauthorize();
    return this.refresh(userId, row.providerAccountId, refreshToken);
  }

  /** Revokes the grant at Google (best effort) and forgets the tokens */
  async disconnect(userId: string): Promise<void> {
    const row = await this.row(userId);
    if (!row) return;
    const token = row.refreshTokenEnc
      ? await this.open(userId, row.refreshTokenEnc, 'refresh')
      : null;
    await this.db
      .delete(oauthAccounts)
      .where(and(eq(oauthAccounts.userId, userId), eq(oauthAccounts.provider, 'google')));
    if (token) {
      await this.fetchFn(REVOKE_ENDPOINT, {
        method: 'POST',
        body: new URLSearchParams({ token }),
        signal: AbortSignal.timeout(10_000),
      }).catch(() => undefined);
    }
  }

  private async refresh(userId: string, googleSub: string, refreshToken: string) {
    const res = await this.fetchFn(TOKEN_ENDPOINT, {
      method: 'POST',
      body: new URLSearchParams({
        client_id: this.credentials.clientId,
        client_secret: this.credentials.clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.json().catch(() => ({}))) as TokenResponse;
    if (res.status === 400 || res.status === 401) {
      // invalid_grant: revoked by the user, or the 7-day limit of an app in Testing mode.
      // Forget the dead token so the UI asks to connect again instead of failing every export
      if (body.error === 'invalid_grant') await this.forget(userId);
      throw failures.youtubeReauthorize();
    }
    if (!res.ok || !body.access_token)
      throw new Error(`Google token refresh failed: ${res.status}`);
    await this.save(userId, googleSub, {
      accessToken: body.access_token,
      refreshToken: null,
      expiresInS: body.expires_in ?? null,
      scopes: body.scope?.split(' ') ?? [YOUTUBE_SCOPE],
    });
    return body.access_token;
  }

  /**
   * Decrypts one stored token, or returns null when it cannot be opened (TOKEN_ENCRYPTION_KEY
   * changed or lost, or the value was tampered with). A bad access token is only a cache miss,
   * since the refresh token gets a new one. A bad refresh token makes the grant unusable for good:
   * forget it so callers ask the user to connect again, instead of every export failing with a
   * generic error.
   */
  private async open(
    userId: string,
    stored: string,
    kind: 'access' | 'refresh',
  ): Promise<string | null> {
    try {
      return this.cipher.decrypt(stored, tokenContext(userId, 'google', kind));
    } catch {
      if (kind === 'refresh') await this.forget(userId);
      return null;
    }
  }

  private async forget(userId: string): Promise<void> {
    await this.db
      .update(oauthAccounts)
      .set({ accessTokenEnc: null, refreshTokenEnc: null })
      .where(and(eq(oauthAccounts.userId, userId), eq(oauthAccounts.provider, 'google')));
  }

  private row(userId: string) {
    return this.db.query.oauthAccounts.findFirst({
      where: and(eq(oauthAccounts.userId, userId), eq(oauthAccounts.provider, 'google')),
    });
  }
}
