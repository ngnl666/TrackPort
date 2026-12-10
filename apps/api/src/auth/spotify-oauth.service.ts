import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { SPOTIFY_SCOPES, TokenCipher, type SpotifyGrant } from '@trackport/worker';
import type { Redis } from 'ioredis';
import { ENV, type Env } from '../config/env.js';
import { REDIS } from '../infra/tokens.js';

const AUTHORIZE = 'https://accounts.spotify.com/authorize';
const TOKEN = 'https://accounts.spotify.com/api/token';
const ME = 'https://api.spotify.com/v1/me';
const TX_TTL_S = 10 * 60;
const DONE_TTL_S = 5 * 60;

/** The fetch for Spotify's accounts service and /me; e2e tests swap in a fake */
export const SPOTIFY_AUTH_FETCH = Symbol.for('trackport.spotify-auth-fetch');

interface Tx {
  userId: string;
  verifier: string;
  returnTo: string;
}

/** A finished authorization waiting for the browser to prove it holds the same session */
interface Pending {
  userId: string;
  spotifyUserId: string;
  grant: SpotifyGrant;
  returnTo: string;
}

export type SpotifyOutcome =
  'connected' | 'denied' | 'failed' | 'wrong_account' | 'not_allowed' | 'unavailable';

const base64url = (b: Buffer) => b.toString('base64url');

/**
 * Spotify Authorization Code with PKCE (no client secret). Spotify only accepts an HTTPS or a
 * 127.0.0.1 redirect URI, never localhost, so locally the callback lands on a host where the
 * browser has no TrackPort cookies. The flow therefore keeps its state in Redis, keyed by the
 * random `state`, and binds the result to the user in a last step on the API's own host:
 *
 *   1. /auth/spotify (session): PKCE verifier + state in Redis, redirect to Spotify
 *   2. /auth/spotify/callback (no cookies needed): exchange the code, keep the tokens encrypted
 *      in Redis under a one-time nonce, redirect to step 3 on API_PUBLIC_URL
 *   3. /auth/spotify/finish (session): only the session that started step 1 may claim them
 *
 * Step 3 is what stops someone from linking their Spotify account to another user's TrackPort
 * account (or the reverse) by sending them an authorize link.
 */
@Injectable()
export class SpotifyOAuthService {
  private readonly cipher: TokenCipher | null;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(SPOTIFY_AUTH_FETCH) private readonly fetchFn: typeof fetch,
  ) {
    this.cipher = env.TOKEN_ENCRYPTION_KEY ? new TokenCipher(env.TOKEN_ENCRYPTION_KEY) : null;
  }

  get configured(): boolean {
    return !!(this.env.SPOTIFY_CLIENT_ID && this.env.SPOTIFY_REDIRECT_URI && this.cipher);
  }

  /**
   * A Personal-tier Spotify app serves its owner and at most 5 accounts listed in its User
   * Management, so connecting is an allowlist: admins and SPOTIFY_ALLOWED_SUBS
   */
  allows(user: { role: string; googleSub: string }): boolean {
    return user.role === 'admin' || this.env.SPOTIFY_ALLOWED_SUBS.includes(user.googleSub);
  }

  async begin(userId: string, returnTo: string): Promise<string> {
    const verifier = base64url(randomBytes(48));
    const state = base64url(randomBytes(32));
    const tx: Tx = { userId, verifier, returnTo };
    await this.redis.set(`oauth:spotify:tx:${state}`, JSON.stringify(tx), 'EX', TX_TTL_S);
    const url = new URL(AUTHORIZE);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: this.env.SPOTIFY_CLIENT_ID!,
      scope: SPOTIFY_SCOPES.join(' '),
      redirect_uri: this.env.SPOTIFY_REDIRECT_URI!,
      state,
      code_challenge_method: 'S256',
      code_challenge: base64url(createHash('sha256').update(verifier).digest()),
    }).toString();
    return url.toString();
  }

  /**
   * Step 2. Returns where to send the browser next: the finish step with a nonce, or the web
   * app with an outcome when it already failed
   */
  async callback(params: {
    code?: string;
    state?: string;
    error?: string;
  }): Promise<{ nonce: string } | { outcome: SpotifyOutcome; returnTo: string }> {
    const raw = params.state ? await this.redis.getdel(`oauth:spotify:tx:${params.state}`) : null;
    if (!raw) return { outcome: 'failed', returnTo: '/' };
    const tx = JSON.parse(raw) as Tx;
    // access_denied: the user cancelled, or is not in the app's User Management
    if (params.error || !params.code) {
      return {
        outcome: params.error === 'access_denied' ? 'denied' : 'failed',
        returnTo: tx.returnTo,
      };
    }

    const tokenRes = await this.fetchFn(TOKEN, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.env.SPOTIFY_CLIENT_ID!,
        grant_type: 'authorization_code',
        code: params.code,
        redirect_uri: this.env.SPOTIFY_REDIRECT_URI!,
        code_verifier: tx.verifier,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const token = (await tokenRes.json().catch(() => ({}))) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
    };
    if (!tokenRes.ok || !token.access_token || !token.refresh_token) {
      return { outcome: 'failed', returnTo: tx.returnTo };
    }
    const scopes = token.scope?.split(' ') ?? [];
    if (!SPOTIFY_SCOPES.every((s) => scopes.includes(s))) {
      return { outcome: 'denied', returnTo: tx.returnTo };
    }

    const meRes = await this.fetchFn(ME, {
      headers: { authorization: `Bearer ${token.access_token}` },
      signal: AbortSignal.timeout(10_000),
    });
    // 403: the Spotify account is not on the app's allowlist in the Developer Dashboard
    if (meRes.status === 403) return { outcome: 'not_allowed', returnTo: tx.returnTo };
    const me = (await meRes.json().catch(() => ({}))) as { id?: string };
    if (!meRes.ok || !me.id) return { outcome: 'failed', returnTo: tx.returnTo };

    const nonce = base64url(randomBytes(32));
    const pending: Pending = {
      userId: tx.userId,
      spotifyUserId: me.id,
      returnTo: tx.returnTo,
      grant: {
        accessToken: token.access_token,
        refreshToken: token.refresh_token,
        expiresInS: token.expires_in ?? null,
        scopes,
      },
    };
    // Encrypted even for five minutes: a Redis dump must not hand out a Spotify account
    await this.redis.set(
      `oauth:spotify:done:${nonce}`,
      this.cipher!.encrypt(JSON.stringify(pending), `spotify-pending:${nonce}`),
      'EX',
      DONE_TTL_S,
    );
    return { nonce };
  }

  /** Step 3: the tokens, if this session is the one that started the flow */
  async claim(nonce: string, sessionUserId: string | null) {
    const stored = await this.redis.getdel(`oauth:spotify:done:${nonce}`);
    if (!stored) return { outcome: 'failed' as const, returnTo: '/' };
    const pending = JSON.parse(this.cipher!.decrypt(stored, `spotify-pending:${nonce}`)) as Pending;
    if (pending.userId !== sessionUserId) {
      return { outcome: 'wrong_account' as const, returnTo: pending.returnTo };
    }
    return { outcome: 'connected' as const, pending };
  }
}
