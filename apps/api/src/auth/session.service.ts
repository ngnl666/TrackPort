import { Inject, Injectable } from '@nestjs/common';
import type { CookieOptions } from 'express';
import { jwtVerify, SignJWT } from 'jose';
import type { UserRole } from '@trackport/contracts';
import { ENV, type Env } from '../config/env.js';

export const SESSION_COOKIE = 'tp_session';
export const OAUTH_TX_COOKIE = 'tp_oauth_tx';

const SESSION_TTL_S = 7 * 24 * 60 * 60;
const OAUTH_TX_TTL_S = 10 * 60;

export interface Session {
  userId: string;
  role: UserRole;
}

/** Values to remember across the OAuth round trip; kept in a short-lived signed cookie so the API stays stateless */
export interface OAuthTx {
  state: string;
  nonce: string;
  codeVerifier: string;
  /**
   * login: sign in, then land on returnTo. youtube: incremental authorization of an already
   * signed-in user, who must come back with the same session (userId) and lands on returnTo
   */
  purpose: 'login' | 'youtube';
  userId?: string;
  returnTo?: string;
}

/**
 * Where the web app may send the user back to after signing in or connecting YouTube: a path on the web app
 * only. Anything else (//evil.com, https://...) would make the callback an open redirect
 */
export function safeReturnPath(value: unknown): string {
  return typeof value === 'string' && /^\/(?!\/)[A-Za-z0-9/_-]*$/.test(value) ? value : '/';
}

@Injectable()
export class SessionService {
  private readonly key: Uint8Array;

  constructor(@Inject(ENV) private readonly env: Env) {
    this.key = new TextEncoder().encode(env.SESSION_SECRET);
  }

  /**
   * app. and api. are the same site (shared parent domain), so SameSite=Lax lets the browser
   * send the cookie on fetch / EventSource (withCredentials) while still blocking cross-site POSTs.
   */
  cookieOptions(maxAgeS: number, path = '/'): CookieOptions {
    return {
      httpOnly: true,
      secure: this.env.API_PUBLIC_URL.startsWith('https://'),
      sameSite: 'lax',
      domain: this.env.COOKIE_DOMAIN || undefined,
      path,
      maxAge: maxAgeS * 1000,
    };
  }

  get sessionCookie() {
    return { name: SESSION_COOKIE, options: this.cookieOptions(SESSION_TTL_S) };
  }

  get oauthTxCookie() {
    return { name: OAUTH_TX_COOKIE, options: this.cookieOptions(OAUTH_TX_TTL_S, '/auth') };
  }

  signSession(session: Session): Promise<string> {
    return new SignJWT({ role: session.role })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(session.userId)
      .setAudience('session')
      .setIssuedAt()
      .setExpirationTime(`${SESSION_TTL_S}s`)
      .sign(this.key);
  }

  async verifySession(token: string): Promise<Session | null> {
    try {
      const { payload } = await jwtVerify(token, this.key, {
        audience: 'session',
        algorithms: ['HS256'],
      });
      if (!payload.sub || (payload.role !== 'admin' && payload.role !== 'user')) return null;
      return { userId: payload.sub, role: payload.role };
    } catch {
      return null;
    }
  }

  signOAuthTx(tx: OAuthTx): Promise<string> {
    return new SignJWT({ ...tx })
      .setProtectedHeader({ alg: 'HS256' })
      .setAudience('oauth_tx')
      .setIssuedAt()
      .setExpirationTime(`${OAUTH_TX_TTL_S}s`)
      .sign(this.key);
  }

  async verifyOAuthTx(token: string | undefined): Promise<OAuthTx | null> {
    if (!token) return null;
    try {
      const { payload } = await jwtVerify(token, this.key, {
        audience: 'oauth_tx',
        algorithms: ['HS256'],
      });
      const { state, nonce, codeVerifier, purpose, userId, returnTo } = payload;
      if (
        typeof state !== 'string' ||
        typeof nonce !== 'string' ||
        typeof codeVerifier !== 'string'
      ) {
        return null;
      }
      if (purpose === 'youtube') {
        if (typeof userId !== 'string') return null;
        return {
          state,
          nonce,
          codeVerifier,
          purpose,
          userId,
          returnTo: safeReturnPath(returnTo),
        };
      }
      return { state, nonce, codeVerifier, purpose: 'login', returnTo: safeReturnPath(returnTo) };
    } catch {
      return null;
    }
  }
}
