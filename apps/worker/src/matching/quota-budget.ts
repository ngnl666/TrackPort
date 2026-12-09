import type { Redis } from 'ioredis';

/** DI token for the shared YouTubeQuotaBudget: searches, review lookups and exports draw from it */
export const YOUTUBE_QUOTA = Symbol.for('trackport.youtube-quota');

/** YouTube's daily quota resets at midnight Pacific time */
const QUOTA_TZ = 'America/Los_Angeles';
const dayFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: QUOTA_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Pacific calendar day, YYYY-MM-DD */
export function quotaDay(now = new Date()): string {
  return dayFmt.format(now);
}

/**
 * Next Pacific midnight as epoch ms, plus a minute of slack. Found by stepping forward to the
 * first instant whose Pacific day differs, which handles PST/PDT without an offset table.
 */
export function nextQuotaReset(now = new Date()): number {
  const today = quotaDay(now);
  let lo = now.getTime();
  let hi = lo + 26 * 3_600_000;
  while (hi - lo > 1_000) {
    const mid = Math.floor((lo + hi) / 2);
    if (quotaDay(new Date(mid)) === today) lo = mid;
    else hi = mid;
  }
  return hi + 60_000;
}

export interface QuotaLimits {
  /** search.list has its own daily cap (about 100 calls) */
  searchesPerDay: number;
  /** Every other endpoint shares 10,000 units a day */
  unitsPerDay: number;
}

export interface QuotaUsage {
  searches: number;
  units: number;
}

/**
 * Check-and-charge in one Lua script, so two workers can never both take the last search.
 * KEYS[1] = quota:youtube:{day}; ARGV = searches, units, search limit, unit limit, ttl seconds.
 */
const CHARGE = `
local s = tonumber(redis.call('HGET', KEYS[1], 'searches') or '0')
local u = tonumber(redis.call('HGET', KEYS[1], 'units') or '0')
if s + tonumber(ARGV[1]) > tonumber(ARGV[3]) or u + tonumber(ARGV[2]) > tonumber(ARGV[4]) then
  return 0
end
redis.call('HINCRBY', KEYS[1], 'searches', ARGV[1])
redis.call('HINCRBY', KEYS[1], 'units', ARGV[2])
redis.call('EXPIRE', KEYS[1], ARGV[5])
return 1
`;

/**
 * The quota budgeter (spec: 配額預算器). Every YouTube call is charged here before it is made:
 * searches and exports alike. When the budget is spent the job is delayed until the reset
 * instead of failing.
 */
export class YouTubeQuotaBudget {
  constructor(
    private readonly redis: Redis,
    private readonly limits: QuotaLimits,
  ) {}

  private key(now = new Date()) {
    return `quota:youtube:${quotaDay(now)}`;
  }

  /** Charges the call if it fits today's budget; false means wait for the reset */
  async charge(cost: { searches?: number; units: number }): Promise<boolean> {
    const ok = await this.redis.eval(
      CHARGE,
      1,
      this.key(),
      cost.searches ?? 0,
      cost.units,
      this.limits.searchesPerDay,
      this.limits.unitsPerDay,
      2 * 24 * 60 * 60,
    );
    return ok === 1;
  }

  /** YouTube said the quota is gone even though our count disagrees: trust YouTube */
  async markExhausted(): Promise<void> {
    await this.redis.hset(this.key(), {
      searches: this.limits.searchesPerDay,
      units: this.limits.unitsPerDay,
    });
  }

  async usage(): Promise<QuotaUsage> {
    const [searches, units] = await this.redis.hmget(this.key(), 'searches', 'units');
    return { searches: Number(searches ?? 0), units: Number(units ?? 0) };
  }
}
