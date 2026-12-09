import { Inject, Injectable } from '@nestjs/common';
import { isTerminalStatus, JobEvent } from '@trackport/contracts';
import type { Redis } from 'ioredis';
import { REDIS } from './config.js';

const STREAM_MAX_LEN = 1_000;
/** Spec: keep a finished job's events for 24 hours, then let Redis drop them */
const FINISHED_TTL_SECONDS = 24 * 60 * 60;
const BLOCK_MS = 15_000;

export const jobEventsKey = (jobId: string) => `job:${jobId}:events`;

export interface StoredJobEvent {
  /** Redis Stream entry id; used as the SSE event id and resumed from via Last-Event-ID */
  id: string;
  event: JobEvent;
}

/**
 * Progress travels through a Redis Stream (ADR-0004) rather than Pub/Sub: entries persist,
 * so a browser that reconnects with Last-Event-ID gets exactly what it missed, and a page
 * opened late replays the job from the start.
 */
@Injectable()
export class JobEventsService {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  /** Appends the event and returns its stream id */
  async publish(jobId: string, event: JobEvent): Promise<string> {
    const key = jobEventsKey(jobId);
    const tx = this.redis
      .multi()
      .xadd(key, 'MAXLEN', '~', STREAM_MAX_LEN, '*', 'data', JSON.stringify(event));
    if (event.type === 'status') {
      // Finished: expire in 24 hours. Running again (an export after done): keep until it ends
      if (isTerminalStatus(event.status)) tx.expire(key, FINISHED_TTL_SECONDS);
      else tx.persist(key);
    }
    const results = await tx.exec();
    const [err, id] = results?.[0] ?? [new Error('XADD did not run'), null];
    if (err) throw err;
    return id as string;
  }

  /** Id of the newest event, or null when the job has none (yet, or they expired) */
  async lastId(jobId: string): Promise<string | null> {
    const [last] = await this.redis.xrevrange(jobEventsKey(jobId), '+', '-', 'COUNT', 1);
    return last?.[0] ?? null;
  }

  /**
   * Yields events after `afterId` ('0' = from the start) until the job reaches a settled
   * status (done, failed, reviewing) or `signal` aborts. Each reader blocks on its own connection, so one slow browser never stalls
   * the shared client.
   */
  async *read(jobId: string, afterId: string, signal: AbortSignal): AsyncGenerator<StoredJobEvent> {
    const conn = this.redis.duplicate();
    const close = () => conn.disconnect();
    signal.addEventListener('abort', close, { once: true });
    let cursor = afterId;
    try {
      while (!signal.aborted) {
        const res = await conn.xread('BLOCK', BLOCK_MS, 'STREAMS', jobEventsKey(jobId), cursor);
        if (!res) continue;
        for (const [, entries] of res) {
          for (const [id, fields] of entries) {
            cursor = id;
            const raw = fields[fields.indexOf('data') + 1];
            const parsed = JobEvent.safeParse(JSON.parse(raw ?? 'null'));
            if (!parsed.success) continue;
            yield { id, event: parsed.data };
            if (parsed.data.type === 'status' && isTerminalStatus(parsed.data.status)) return;
          }
        }
      }
    } catch (err) {
      // disconnect() during a blocking XREAD rejects it; that is the normal way out on abort
      if (!signal.aborted) throw err;
    } finally {
      signal.removeEventListener('abort', close);
      close();
    }
  }
}
