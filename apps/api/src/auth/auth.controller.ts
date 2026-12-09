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
import { GOOGLE_TOKENS, type GoogleTokenStore } from '@trackport/worker';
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
    @Inject(ENV) private readonly env: Env,
    @Inject(Logger) private readonly logger: Logger,
  ) {}

  @Get('google')
  async startGoogleLogin(@Res() res: Response): Promise<void> {
    const { url, tx } = await this.google.beginLogin();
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
    const token: unknown = req.cookies?.[SESSION_COOKIE];
    const session = typeof token === 'string' ? await this.sessions.verifySession(token) : null;
    const user = session ? await this.users.findById(session.userId) : undefined;
    if (!user) {
      const home = new URL('/', this.env.WEB_PUBLIC_URL);
      home.searchParams.set('login', 'required');
      return res.redirect(302, home.toString());
    }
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

    const back = new URL('/', this.env.WEB_PUBLIC_URL);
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
      back.searchParams.set('login', 'failed');
    }
    res.redirect(302, back.toString());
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

  private webUrl(path: string, youtube: YouTubeOutcome): string {
    const url = new URL(path, this.env.WEB_PUBLIC_URL);
    url.searchParams.set('youtube', youtube);
    return url.toString();
  }
}
