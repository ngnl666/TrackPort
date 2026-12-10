import { and, eq, oauthAccounts, type Database } from '@trackport/db';
import { failures } from '../errors.js';
import type { AccessTokenSource } from './google-tokens.js';
import { tokenContext, type TokenCipher } from './token-cipher.js';

/** Create playlists (private or public) and read them back to skip songs already added */
export const SPOTIFY_SCOPES = [
  'playlist-modify-private',
  'playlist-modify-public',
  'playlist-read-private',
];

const TOKEN_ENDPOINT = 'https://accounts.spotify.com/api/token';
const EXPIRY_SLACK_MS = 60_000;

export const SPOTIFY_TOKENS = Symbol.for('trackport.spotify-tokens');

export interface SpotifyGrant {
  accessToken: string;
  refreshToken: string | null;
  expiresInS: number | null;
  scopes: string[];
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
}

/**
 * Spotify OAuth tokens in oauth_accounts, AES-GCM encrypted like Google's. The app uses
 * Authorization Code with PKCE, so refreshing needs only the client id (no secret on the
 * server). A refresh may return a new refresh token; when it does, it replaces the old one.
 */
export class SpotifyTokenStore implements AccessTokenSource {
  constructor(
    private readonly db: Database,
    private readonly cipher: TokenCipher,
    private readonly clientId: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async save(userId: string, spotifyUserId: string, grant: SpotifyGrant): Promise<void> {
    const values = {
      accessTokenEnc: this.cipher.encrypt(
        grant.accessToken,
        tokenContext(userId, 'spotify', 'access'),
      ),
      expiresAt: grant.expiresInS ? new Date(Date.now() + grant.expiresInS * 1000) : null,
      scopes: grant.scopes,
      ...(grant.refreshToken && {
        refreshTokenEnc: this.cipher.encrypt(
          grant.refreshToken,
          tokenContext(userId, 'spotify', 'refresh'),
        ),
      }),
    };
    await this.db
      .insert(oauthAccounts)
      .values({ userId, provider: 'spotify', providerAccountId: spotifyUserId, ...values })
      .onConflictDoUpdate({
        target: [oauthAccounts.userId, oauthAccounts.provider],
        set: { providerAccountId: spotifyUserId, ...values },
      });
  }

  async connected(userId: string): Promise<boolean> {
    const row = await this.row(userId);
    if (!row?.refreshTokenEnc) return false;
    return (await this.open(userId, row.refreshTokenEnc, 'refresh')) !== null;
  }

  async accessToken(userId: string, opts: { forceRefresh?: boolean } = {}): Promise<string> {
    const row = await this.row(userId);
    if (!row?.refreshTokenEnc) throw failures.spotifyReauthorize();
    const fresh =
      row.accessTokenEnc && row.expiresAt && row.expiresAt.getTime() - EXPIRY_SLACK_MS > Date.now();
    if (fresh && !opts.forceRefresh) {
      const access = await this.open(userId, row.accessTokenEnc!, 'access');
      if (access !== null) return access;
    }
    const refreshToken = await this.open(userId, row.refreshTokenEnc, 'refresh');
    if (refreshToken === null) throw failures.spotifyReauthorize();
    return this.refresh(userId, row.providerAccountId, refreshToken, row.scopes);
  }

  /** Spotify has no revoke endpoint for apps; forgetting the tokens is all we can do */
  async disconnect(userId: string): Promise<void> {
    await this.db
      .delete(oauthAccounts)
      .where(and(eq(oauthAccounts.userId, userId), eq(oauthAccounts.provider, 'spotify')));
  }

  private async refresh(
    userId: string,
    spotifyUserId: string,
    refreshToken: string,
    scopes: string[],
  ): Promise<string> {
    const res = await this.fetchFn(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.clientId,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.json().catch(() => ({}))) as TokenResponse;
    if (res.status === 400 || res.status === 401) {
      // invalid_grant: revoked, expired, or the user was removed from the app's allowlist
      if (body.error === 'invalid_grant') await this.forget(userId);
      throw failures.spotifyReauthorize();
    }
    if (!res.ok || !body.access_token) {
      throw new Error(`Spotify token refresh failed: ${res.status}`);
    }
    await this.save(userId, spotifyUserId, {
      accessToken: body.access_token,
      refreshToken: body.refresh_token ?? null,
      expiresInS: body.expires_in ?? null,
      scopes: body.scope ? body.scope.split(' ') : scopes,
    });
    return body.access_token;
  }

  /** null when the stored token cannot be decrypted (key changed); see GoogleTokenStore */
  private async open(
    userId: string,
    stored: string,
    kind: 'access' | 'refresh',
  ): Promise<string | null> {
    try {
      return this.cipher.decrypt(stored, tokenContext(userId, 'spotify', kind));
    } catch {
      if (kind === 'refresh') await this.forget(userId);
      return null;
    }
  }

  private async forget(userId: string): Promise<void> {
    await this.db
      .update(oauthAccounts)
      .set({ accessTokenEnc: null, refreshTokenEnc: null })
      .where(and(eq(oauthAccounts.userId, userId), eq(oauthAccounts.provider, 'spotify')));
  }

  private row(userId: string) {
    return this.db.query.oauthAccounts.findFirst({
      where: and(eq(oauthAccounts.userId, userId), eq(oauthAccounts.provider, 'spotify')),
    });
  }
}
