import { Inject, Injectable } from '@nestjs/common';
import { budgetDay } from '@trackport/contracts';
import type { Redis } from 'ioredis';
import { REDIS, WORKER_CONFIG, type WorkerConfig } from './config.js';

/** Stored in micro-dollars so INCRBY stays an exact integer */
const MICRO = 1_000_000;
const TTL_SECONDS = 2 * 24 * 60 * 60;

/**
 * Site-wide daily Claude budget (spec: abuse protection). Every call adds its cost to
 * budget:claude:{YYYY-MM-DD} (Taipei day); once the total reaches the limit, non-admin AI work
 * stops until the next day. The Anthropic Console spend cap is the backstop behind this.
 */
@Injectable()
export class BudgetService {
  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(WORKER_CONFIG) private readonly config: WorkerConfig,
  ) {}

  private key(now = new Date()) {
    return `budget:claude:${budgetDay(now)}`;
  }

  async spentTodayUsd(): Promise<number> {
    return Number((await this.redis.get(this.key())) ?? 0) / MICRO;
  }

  async isExhausted(): Promise<boolean> {
    return (await this.spentTodayUsd()) >= this.config.claudeDailyBudgetUsd;
  }

  async add(costUsd: number): Promise<void> {
    const key = this.key();
    await this.redis
      .multi()
      .incrby(key, Math.ceil(costUsd * MICRO))
      .expire(key, TTL_SECONDS)
      .exec();
  }
}
