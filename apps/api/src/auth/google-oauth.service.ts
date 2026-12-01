import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import * as oauth from 'oauth4webapi';
import { ENV, type Env } from '../config/env.js';
import type { OAuthTx } from './session.service.js';

const GOOGLE_ISSUER = new URL('https://accounts.google.com');
/** Login asks for basic identity only; the YouTube scope is requested at export time via incremental authorization (week 4) */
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

  /** Builds the Google authorization URL and the state / nonce / PKCE verifier to keep in a cookie */
  async beginLogin(): Promise<{ url: string; tx: OAuthTx }> {
    const { client } = this.credentials();
    const as = await this.authorizationServer();
    const tx: OAuthTx = {
      state: oauth.generateRandomState(),
      nonce: oauth.generateRandomNonce(),
      codeVerifier: oauth.generateRandomCodeVerifier(),
    };
    const url = new URL(as.authorization_endpoint!);
    url.search = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: this.redirectUri,
      response_type: 'code',
      scope: LOGIN_SCOPES,
      state: tx.state,
      nonce: tx.nonce,
      code_challenge: await oauth.calculatePKCECodeChallenge(tx.codeVerifier),
      code_challenge_method: 'S256',
      prompt: 'select_account',
    }).toString();
    return { url: url.toString(), tx };
  }

  /** Validates the callback, exchanges the code, verifies the ID token and returns the Google identity */
  async completeLogin(callbackUrl: URL, tx: OAuthTx): Promise<GoogleIdentity> {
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
}
