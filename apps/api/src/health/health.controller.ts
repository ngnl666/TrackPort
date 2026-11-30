import { Controller, Get, HttpStatus, Inject, Res } from '@nestjs/common';
import type { HealthResponse } from '@trackport/contracts';
import type { Database } from '@trackport/db';
import { sql } from 'drizzle-orm';
import type { Response } from 'express';
import type { Redis } from 'ioredis';
import { ENV, type Env } from '../config/env.js';
import { DB, REDIS } from '../infra/tokens.js';

@Controller('health')
export class HealthController {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @Get()
  async check(@Res({ passthrough: true }) res: Response): Promise<HealthResponse> {
    const [postgres, redis] = await Promise.all([
      this.db
        .execute(sql`select 1`)
        .then(() => 'up' as const)
        .catch(() => 'down' as const),
      this.redis
        .ping()
        .then(() => 'up' as const)
        .catch(() => 'down' as const),
    ]);
    const status = postgres === 'up' && redis === 'up' ? 'up' : 'down';
    if (status === 'down') res.status(HttpStatus.SERVICE_UNAVAILABLE);
    return { status, role: this.env.APP_ROLE, checks: { postgres, redis } };
  }
}
