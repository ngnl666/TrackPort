import {
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  GOOGLE_TOKENS,
  SPOTIFY_TOKENS,
  type GoogleTokenStore,
  type SpotifyTokenStore,
} from '@trackport/worker';
import type { Request, Response } from 'express';
import { Logger } from 'nestjs-pino';
import * as oauth from 'oauth4webapi';
import { ENV, type Env } from '../config/env.js';
import { GoogleOAuthService } from './google-oauth.service.js';
import { CurrentSession, SessionGuard } from './session.guard.js';
import {
  OAUTH_TX_COOKIE,
  safeReturnPath,
  SESSION_COOKIE,
  SessionService,
  type OAuthTx,
  type Session,
} from './session.service.js';
import { SpotifyOAuthService, type SpotifyOutcome } from './spotify-oauth.service.js';
import { UsersService } from './users.service.js';

/** Outcome of connecting YouTube, shown by the web page the user returns to (?youtube=) */
type YouTubeOutcome = 'connected' | 'denied' | 'failed' | 'wrong_account' | 'unavailable';

@Controller('auth')
export class AuthController {
  constructor(
    @Inject(GoogleOAuthService) private readonly google: GoogleOAuthService,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(UsersService) private readonly users: UsersService,
    @Inject(GOOGLE_TOKENS) private readonly tokens: GoogleTokenStore | null,
    @Inject(SpotifyOAuthService) private readonly spotifyAuth: SpotifyOAuthService,
    @Inject(SPOTIFY_TOKENS) private readonly spotifyTokens: SpotifyTokenStore | null,
    @Inject(ENV) private readonly env: Env,
    @Inject(Logger) private readonly logger: Logger,
  ) {}

  @Get('google')
  async startGoogleLogin(
    @Query('returnTo') returnTo: unknown,
    @Res() res: Response,
  ): Promise<void> {
    const { url, tx } = await this.google.beginLogin(safeReturnPath(returnTo));
    await this.redirectWithTx(res, url, tx);
  }

  /**
   * Starts incremental authorization for YouTube. A browser navigation, not a fetch: every
   * outcome is a redirect back to the web app, never a JSON error page.
   */
  @Get('google/youtube')
  async startYouTubeGrant(
    @Req() req: Request,
    @Query('returnTo') returnTo: unknown,
    @Res() res: Response,
  ): Promise<void> {
    const back = safeReturnPath(returnTo);
    const user = await this.sessionUser(req);
    if (!user) return res.redirect(302, this.loginRequired());
    if (!this.tokens) return res.redirect(302, this.webUrl(back, 'unavailable'));
    const { url, tx } = await this.google.beginYouTubeGrant(user, back);
    await this.redirectWithTx(res, url, tx);
  }

  @Get('google/callback')
  async callback(@Req() req: Request, @Res() res: Response): Promise<void> {
    const txCookie = this.sessions.oauthTxCookie;
    res.clearCookie(txCookie.name, { ...txCookie.options, maxAge: undefined });

    const tx = await this.sessions.verifyOAuthTx(
      req.cookies?.[OAUTH_TX_COOKIE] as string | undefined,
    );
    const callbackUrl = new URL(req.originalUrl, this.env.API_PUBLIC_URL);
    if (tx?.purpose === 'youtube') {
      const outcome = await this.completeYouTube(req, callbackUrl, tx);
      return res.redirect(302, this.webUrl(tx.returnTo ?? '/', outcome));
    }

    const back = new URL(tx?.returnTo ?? '/', this.env.WEB_PUBLIC_URL);
    if (!tx) {
      back.searchParams.set('login', 'expired');
      return res.redirect(302, back.toString());
    }

    try {
      const identity = await this.google.completeLogin(callbackUrl, tx);
      const user = await this.users.upsertFromGoogle(identity);
      const session = this.sessions.sessionCookie;
      res.cookie(
        session.name,
        await this.sessions.signSession({ userId: user.id, role: user.role }),
        session.options,
      );
    } catch (err) {
      this.logger.warn({ err }, 'google login failed');
      // The home page is where login errors are shown
      back.pathname = '/';
      back.searchParams.set('login', 'failed');
    }
    res.redirect(302, back.toString());
  }

  /**
   * Step 1 of connecting Spotify (see SpotifyOAuthService). A browser navigation like the
   * YouTube grant: every outcome is a redirect back to the web app (?spotify=)
   */
  @Get('spotify')
  async startSpotify(
    @Req() req: Request,
    @Query('returnTo') returnTo: unknown,
    @Res() res: Response,
  ): Promise<void> {
    const back = safeReturnPath(returnTo);
    const user = await this.sessionUser(req);
    if (!user) return res.redirect(302, this.loginRequired());
    if (!this.spotifyAuth.configured || !this.spotifyTokens) {
      return res.redirect(302, this.webUrl(back, 'unavailable', 'spotify'));
    }
    if (!this.spotifyAuth.allows(user)) {
      return res.redirect(302, this.webUrl(back, 'not_allowed', 'spotify'));
    }
    res.redirect(302, await this.spotifyAuth.begin(user.id, back));
  }

  /** Step 2: Spotify redirects here (SPOTIFY_REDIRECT_URI, maybe 127.0.0.1); no cookies needed */
  @Get('spotify/callback')
  async spotifyCallback(
    @Query() query: Record<string, unknown>,
    @Res() res: Response,
  ): Promise<void> {
    const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
    try {
      const result = await this.spotifyAuth.callback({
        code: str(query.code),
        state: str(query.state),
        error: str(query.error),
      });
      if ('nonce' in result) {
        const finish = new URL('/auth/spotify/finish', this.env.API_PUBLIC_URL);
        finish.searchParams.set('nonce', result.nonce);
        return res.redirect(302, finish.toString());
      }
      res.redirect(302, this.webUrl(result.returnTo, result.outcome, 'spotify'));
    } catch (err) {
      this.logger.warn({ err }, 'spotify authorization failed');
      res.redirect(302, this.webUrl('/', 'failed', 'spotify'));
    }
  }

  /** Step 3, on the API's own host: only the session that started the flow gets the tokens */
  @Get('spotify/finish')
  async spotifyFinish(
    @Req() req: Request,
    @Query('nonce') nonce: unknown,
    @Res() res: Response,
  ): Promise<void> {
    if (typeof nonce !== 'string' || !this.spotifyTokens) {
      return res.redirect(302, this.webUrl('/', 'failed', 'spotify'));
    }
    const user = await this.sessionUser(req);
    const result = await this.spotifyAuth.claim(nonce, user?.id ?? null);
    if (result.outcome === 'connected') {
      const { pending } = result;
      await this.spotifyTokens.save(pending.userId, pending.spotifyUserId, pending.grant);
      return res.redirect(302, this.webUrl(pending.returnTo, 'connected', 'spotify'));
    }
    res.redirect(302, this.webUrl(result.returnTo, result.outcome, 'spotify'));
  }

  /** Forgets the Spotify tokens (Spotify has no revoke endpoint for apps) */
  @Post('spotify/disconnect')
  @HttpCode(204)
  @UseGuards(SessionGuard)
  async disconnectSpotify(@CurrentSession() session: Session): Promise<void> {
    await this.spotifyTokens?.disconnect(session.userId);
  }

  /** Revokes the YouTube grant at Google and deletes the stored tokens */
  @Post('google/youtube/disconnect')
  @HttpCode(204)
  @UseGuards(SessionGuard)
  async disconnectYouTube(@CurrentSession() session: Session): Promise<void> {
    await this.tokens?.disconnect(session.userId);
  }

  @Post('logout')
  @HttpCode(204)
  logout(@Res({ passthrough: true }) res: Response): void {
    const session = this.sessions.sessionCookie;
    res.clearCookie(session.name, { ...session.options, maxAge: undefined });
  }

  private async completeYouTube(req: Request, callbackUrl: URL, tx: OAuthTx) {
    let outcome: YouTubeOutcome = 'failed';
    try {
      // The browser must still hold the session that started the grant
      const token: unknown = req.cookies?.[SESSION_COOKIE];
      const session = typeof token === 'string' ? await this.sessions.verifySession(token) : null;
      const user = session ? await this.users.findById(session.userId) : undefined;
      if (!this.tokens) return 'unavailable';
      if (!user || user.id !== tx.userId) return 'failed';

      const grant = await this.google.completeYouTubeGrant(callbackUrl, tx);
      // Tokens of another Google account would export into someone else's channel
      if (grant.sub !== user.googleSub) return 'wrong_account';
      await this.tokens.save(user.id, grant.sub, grant.tokens);
      outcome = 'connected';
    } catch (err) {
      // access_denied: the user cancelled, or is not a test user while the app is in Testing
      const denied =
        err instanceof oauth.AuthorizationResponseError && err.error === 'access_denied';
      outcome = denied || /scope not granted/.test(String(err)) ? 'denied' : 'failed';
      this.logger.warn({ err }, 'youtube authorization failed');
    }
    return outcome;
  }

  private async redirectWithTx(res: Response, url: string, tx: OAuthTx): Promise<void> {
    const cookie = this.sessions.oauthTxCookie;
    res.cookie(cookie.name, await this.sessions.signOAuthTx(tx), cookie.options);
    res.redirect(302, url);
  }

  /** The web page to return to, with the outcome as ?youtube= or ?spotify= */
  private webUrl(
    path: string,
    outcome: YouTubeOutcome | SpotifyOutcome,
    param: 'youtube' | 'spotify' = 'youtube',
  ): string {
    const url = new URL(path, this.env.WEB_PUBLIC_URL);
    url.searchParams.set(param, outcome);
    return url.toString();
  }

  private loginRequired(): string {
    const home = new URL('/', this.env.WEB_PUBLIC_URL);
    home.searchParams.set('login', 'required');
    return home.toString();
  }

  /** The signed-in user of this browser, or undefined */
  private async sessionUser(req: Request) {
    const token: unknown = req.cookies?.[SESSION_COOKIE];
    const session = typeof token === 'string' ? await this.sessions.verifySession(token) : null;
    return session ? this.users.findById(session.userId) : undefined;
  }
}
