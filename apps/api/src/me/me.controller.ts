import { Controller, Get, Inject, UnauthorizedException, UseGuards } from '@nestjs/common';
import { quotaPeriod, type MeResponse, type UsageResponse } from '@trackport/contracts';
import { and, type Database, eq, usageCounters } from '@trackport/db';
import { CurrentSession, SessionGuard } from '../auth/session.guard.js';
import type { Session } from '../auth/session.service.js';
import { UsersService } from '../auth/users.service.js';
import {
  GOOGLE_TOKENS,
  SPOTIFY_TOKENS,
  type GoogleTokenStore,
  type SpotifyTokenStore,
} from '@trackport/worker';
import { SpotifyOAuthService } from '../auth/spotify-oauth.service.js';
import { DB } from '../infra/tokens.js';

@Controller('me')
@UseGuards(SessionGuard)
export class MeController {
  constructor(
    @Inject(UsersService) private readonly users: UsersService,
    @Inject(DB) private readonly db: Database,
    @Inject(GOOGLE_TOKENS) private readonly tokens: GoogleTokenStore | null,
    @Inject(SPOTIFY_TOKENS) private readonly spotifyTokens: SpotifyTokenStore | null,
    @Inject(SpotifyOAuthService) private readonly spotifyAuth: SpotifyOAuthService,
  ) {}

  private async user(session: Session) {
    const user = await this.users.findById(session.userId);
    if (!user) throw new UnauthorizedException(); // account deleted but the cookie is still around
    return user;
  }

  @Get()
  async me(@CurrentSession() session: Session): Promise<MeResponse> {
    const u = await this.user(session);
    return {
      id: u.id,
      email: u.email,
      name: u.name,
      avatarUrl: u.avatarUrl,
      role: u.role,
      youtubeConnected: (await this.tokens?.hasYouTube(u.id)) ?? false,
      spotify: {
        available:
          !!this.spotifyTokens && this.spotifyAuth.configured && this.spotifyAuth.allows(u),
        connected: (await this.spotifyTokens?.connected(u.id)) ?? false,
      },
    };
  }

  /** Powers the "N jobs left this month" UI; admins are unlimited, so limit and remaining are null */
  @Get('usage')
  async usage(@CurrentSession() session: Session): Promise<UsageResponse> {
    const u = await this.user(session);
    const { period, resetsAt } = quotaPeriod();
    const row = await this.db.query.usageCounters.findFirst({
      where: and(eq(usageCounters.userId, u.id), eq(usageCounters.period, period)),
    });
    const used = row?.jobsUsed ?? 0;
    const limit = u.role === 'admin' ? null : u.jobQuota;
    return {
      period,
      used,
      limit,
      remaining: limit === null ? null : Math.max(0, limit - used),
      resetsAt,
    };
  }
}
