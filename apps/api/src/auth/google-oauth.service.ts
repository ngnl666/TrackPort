import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { YOUTUBE_SCOPE, type GrantedTokens } from '@trackport/worker';
import * as oauth from 'oauth4webapi';
import { ENV, type Env } from '../config/env.js';
import type { OAuthTx } from './session.service.js';

const GOOGLE_ISSUER = new URL('https://accounts.google.com');
/** Login asks for basic identity only; the YouTube scope is requested at export time (beginYouTubeGrant) */
const LOGIN_SCOPES = 'openid email profile';

export interface GoogleIdentity {
  sub: string;
  email: string;
  name: string | null;
  picture: string | null;
}

export class GoogleLoginError extends Error {}

@Injectable()
export class GoogleOAuthService {
  private asPromise: Promise<oauth.AuthorizationServer> | undefined;

  constructor(@Inject(ENV) private readonly env: Env) {}

  get redirectUri(): string {
    return new URL('/auth/google/callback', this.env.API_PUBLIC_URL).toString();
  }

  private credentials() {
    const { GOOGLE_CLIENT_ID: id, GOOGLE_CLIENT_SECRET: secret } = this.env;
    if (!id || !secret) {
      throw new ServiceUnavailableException('Google OAuth is not configured');
    }
    return {
      client: { client_id: id } satisfies oauth.Client,
      auth: oauth.ClientSecretPost(secret),
    };
  }

  private authorizationServer(): Promise<oauth.AuthorizationServer> {
    this.asPromise ??= oauth
      .discoveryRequest(GOOGLE_ISSUER, { algorithm: 'oidc' })
      .then((res) => oauth.processDiscoveryResponse(GOOGLE_ISSUER, res))
      .catch((err: unknown) => {
        this.asPromise = undefined; // retry next time instead of caching the failure
        throw err;
      });
    return this.asPromise;
  }

  /**
   * Builds the Google authorization URL and the state / nonce / PKCE verifier to keep in a
   * cookie. returnTo: the web page to land on afterwards (a shared page signs in and comes back)
   */
  async beginLogin(returnTo = '/'): Promise<{ url: string; tx: OAuthTx }> {
    return this.authorize(
      LOGIN_SCOPES,
      { purpose: 'login', returnTo },
      { prompt: 'select_account' },
    );
  }

  /**
   * Incremental authorization (spec: 登入與 YouTube 授權分開要): ask a signed-in user for the
   * YouTube scope only when they export. include_granted_scopes keeps the login scopes;
   * access_type=offline with prompt=consent makes Google return a refresh token every time,
   * so the export worker can act after the access token's hour is up.
   */
  async beginYouTubeGrant(
    user: { id: string; email: string },
    returnTo: string,
  ): Promise<{ url: string; tx: OAuthTx }> {
    return this.authorize(
      `openid ${YOUTUBE_SCOPE}`,
      { purpose: 'youtube', userId: user.id, returnTo },
      {
        include_granted_scopes: 'true',
        access_type: 'offline',
        prompt: 'consent',
        // Preselects the account the user signed in with; the callback still checks the sub
        login_hint: user.email,
      },
    );
  }

  /** Validates the callback, exchanges the code, verifies the ID token and returns the Google identity */
  async completeLogin(callbackUrl: URL, tx: OAuthTx): Promise<GoogleIdentity> {
    const { claims } = await this.exchange(callbackUrl, tx);

    // Spec: identify users by sub and require email_verified === true
    if (claims.email_verified !== true || typeof claims.email !== 'string') {
      throw new GoogleLoginError('email not verified');
    }
    return {
      sub: claims.sub,
      email: claims.email,
      name: typeof claims.name === 'string' ? claims.name : null,
      picture: typeof claims.picture === 'string' ? claims.picture : null,
    };
  }

  /** The Google account that granted access, and the tokens to store */
  async completeYouTubeGrant(
    callbackUrl: URL,
    tx: OAuthTx,
  ): Promise<{ sub: string; tokens: GrantedTokens }> {
    const { claims, result } = await this.exchange(callbackUrl, tx);
    const scopes = result.scope?.split(' ') ?? [];
    // Google's consent screen lets the user untick the YouTube box and still continue
    if (!scopes.includes(YOUTUBE_SCOPE)) throw new GoogleLoginError('youtube scope not granted');
    return {
      sub: claims.sub,
      tokens: {
        accessToken: result.access_token,
        refreshToken: result.refresh_token ?? null,
        expiresInS: result.expires_in ?? null,
        scopes,
      },
    };
  }

  private async authorize(
    scope: string,
    tx: Pick<OAuthTx, 'purpose' | 'userId' | 'returnTo'>,
    extra: Record<string, string>,
  ): Promise<{ url: string; tx: OAuthTx }> {
    const { client } = this.credentials();
    const as = await this.authorizationServer();
    const full: OAuthTx = {
      ...tx,
      state: oauth.generateRandomState(),
      nonce: oauth.generateRandomNonce(),
      codeVerifier: oauth.generateRandomCodeVerifier(),
    };
    const url = new URL(as.authorization_endpoint!);
    url.search = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: this.redirectUri,
      response_type: 'code',
      scope,
      state: full.state,
      nonce: full.nonce,
      code_challenge: await oauth.calculatePKCECodeChallenge(full.codeVerifier),
      code_challenge_method: 'S256',
      ...extra,
    }).toString();
    return { url: url.toString(), tx: full };
  }

  /** State check, code exchange with PKCE, ID token verification with the nonce */
  private async exchange(callbackUrl: URL, tx: OAuthTx) {
    const { client, auth } = this.credentials();
    const as = await this.authorizationServer();

    const params = oauth.validateAuthResponse(as, client, callbackUrl, tx.state);
    const response = await oauth.authorizationCodeGrantRequest(
      as,
      client,
      auth,
      params,
      this.redirectUri,
      tx.codeVerifier,
    );
    const result = await oauth.processAuthorizationCodeResponse(as, client, response, {
      expectedNonce: tx.nonce,
      requireIdToken: true,
    });
    const claims = oauth.getValidatedIdTokenClaims(result);
    if (!claims) throw new GoogleLoginError('missing id_token');
    return { claims, result };
  }
}
