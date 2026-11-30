import { Controller, Get, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Logger } from 'nestjs-pino';
import { ENV, type Env } from '../config/env.js';
import { GoogleOAuthService } from './google-oauth.service.js';
import { OAUTH_TX_COOKIE, SessionService } from './session.service.js';
import { UsersService } from './users.service.js';

@Controller('auth')
export class AuthController {
  constructor(
    @Inject(GoogleOAuthService) private readonly google: GoogleOAuthService,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(UsersService) private readonly users: UsersService,
    @Inject(ENV) private readonly env: Env,
    @Inject(Logger) private readonly logger: Logger,
  ) {}

  @Get('google')
  async startGoogleLogin(@Res() res: Response): Promise<void> {
    const { url, tx } = await this.google.beginLogin();
    const cookie = this.sessions.oauthTxCookie;
    res.cookie(cookie.name, await this.sessions.signOAuthTx(tx), cookie.options);
    res.redirect(302, url);
  }

  @Get('google/callback')
  async callback(@Req() req: Request, @Res() res: Response): Promise<void> {
    const txCookie = this.sessions.oauthTxCookie;
    res.clearCookie(txCookie.name, { ...txCookie.options, maxAge: undefined });

    const tx = await this.sessions.verifyOAuthTx(
      req.cookies?.[OAUTH_TX_COOKIE] as string | undefined,
    );
    const back = new URL('/', this.env.WEB_PUBLIC_URL);
    if (!tx) {
      back.searchParams.set('login', 'expired');
      return res.redirect(302, back.toString());
    }

    try {
      const identity = await this.google.completeLogin(
        new URL(req.originalUrl, this.env.API_PUBLIC_URL),
        tx,
      );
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

  @Post('logout')
  @HttpCode(204)
  logout(@Res({ passthrough: true }) res: Response): void {
    const session = this.sessions.sessionCookie;
    res.clearCookie(session.name, { ...session.options, maxAge: undefined });
  }
}
