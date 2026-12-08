import type { Redis } from 'ioredis';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * At most one call per `intervalMs` across every worker process: whoever sets the key with
 * NX + PX holds the slot, everyone else waits for its TTL. Kept in Redis rather than memory so
 * the limit still holds once the worker runs as several containers.
 */
export class RedisRateLimiter {
  constructor(private readonly redis: Redis) {}

  async acquire(name: string, intervalMs: number, timeoutMs = 30_000): Promise<void> {
    const key = `ratelimit:${name}`;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if ((await this.redis.set(key, '1', 'PX', intervalMs, 'NX')) === 'OK') return;
      const ttl = await this.redis.pttl(key);
      await sleep(Math.max(ttl, 20));
    }
    throw new Error(`Rate limiter ${name} timed out after ${timeoutMs} ms`);
  }
}
