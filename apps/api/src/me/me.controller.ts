import { Controller, Get, Inject, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { MeResponse, UsageResponse } from '@trackport/contracts';
import { usageCounters, type Database } from '@trackport/db';
import { and, eq } from 'drizzle-orm';
import { CurrentSession, SessionGuard } from '../auth/session.guard.js';
import type { Session } from '../auth/session.service.js';
import { UsersService } from '../auth/users.service.js';
import { DB } from '../infra/tokens.js';
import { quotaPeriod } from './period.js';

@Controller('me')
@UseGuards(SessionGuard)
export class MeController {
  constructor(
    @Inject(UsersService) private readonly users: UsersService,
    @Inject(DB) private readonly db: Database,
  ) {}

  private async user(session: Session) {
    const user = await this.users.findById(session.userId);
    if (!user) throw new UnauthorizedException(); // account deleted but the cookie is still around
    return user;
  }

  @Get()
  async me(@CurrentSession() session: Session): Promise<MeResponse> {
    const u = await this.user(session);
    return { id: u.id, email: u.email, name: u.name, avatarUrl: u.avatarUrl, role: u.role };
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
