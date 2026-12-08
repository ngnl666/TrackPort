import Anthropic from '@anthropic-ai/sdk';
import { fileURLToPath } from 'node:url';
import {
  Inject,
  Injectable,
  Logger,
  Module,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { Database } from '@trackport/db';
import { DelayedError, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { MUSICBRAINZ_CLIENT, MusicBrainzApi } from './adapters/musicbrainz.adapter.js';
import { YOUTUBE_CLIENT, YouTubeApi, type YouTubeClient } from './adapters/youtube.adapter.js';
import { DB, REDIS, WORKER_CONFIG, type WorkerConfig } from './config.js';
import { CONVERSION_QUEUE, type ConversionJobData } from './conversion-queue.js';
import { ConversionProcessor } from './conversion.processor.js';
import { JobFailure, QuotaExhausted } from './errors.js';
import { createRecordingFetch } from './http/recording-fetch.js';
import { ARBITER, ClaudeArbiter, type Arbiter } from './llm/arbiter.js';
import { ClaudeTrackParser, TRACK_PARSER } from './llm/track-parser.js';
import { PgMappingStore } from './matching/mapping-store.js';
import { MatchingEngine, redisSearchCache } from './matching/matching-engine.js';
import { YouTubeQuotaBudget, nextQuotaReset } from './matching/quota-budget.js';
import { RedisRateLimiter } from './matching/rate-limiter.js';
import type { MusicBrainzClient } from './adapters/musicbrainz.adapter.js';

const HTTP_FETCH = Symbol('trackport.http-fetch');
const ANTHROPIC = Symbol('trackport.anthropic');

/** Runs the BullMQ worker for the conversion queue inside this process */
@Injectable()
class ConversionWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('ConversionWorker');
  private worker?: Worker<ConversionJobData>;

  constructor(
    @Inject(WORKER_CONFIG) private readonly config: WorkerConfig,
    @Inject(ConversionProcessor) private readonly processor: ConversionProcessor,
  ) {}

  onApplicationBootstrap(): void {
    this.worker = new Worker<ConversionJobData>(
      CONVERSION_QUEUE,
      async (job, token) => {
        try {
          await this.processor.process(job.data.jobId);
        } catch (err) {
          if (!(err instanceof QuotaExhausted)) throw err;
          // Not a failure: park the job until the quota resets. It resumes with the tracks
          // that are still pending, and the attempt does not count towards the retry limit
          const until = nextQuotaReset();
          await this.processor.waitForQuota(job.data.jobId, until);
          await job.moveToDelayed(until, token);
          throw new DelayedError();
        }
      },
      // A blocking connection of its own, as BullMQ requires for workers
      {
        connection: { url: this.config.redisUrl, maxRetriesPerRequest: null },
        concurrency: this.config.concurrency,
        prefix: this.config.queuePrefix,
      },
    );
    this.worker.on('failed', (job, err) => {
      if (!job) return;
      const finalAttempt =
        err instanceof JobFailure || job.attemptsMade >= (job.opts.attempts ?? 1);
      if (!finalAttempt) {
        this.logger.warn({ jobId: job.data.jobId, err: err.message }, 'attempt failed, retrying');
        return;
      }
      void this.processor.fail(job.data.jobId, err).catch((e: unknown) => {
        this.logger.error({ jobId: job.data.jobId, err: e }, 'could not mark job failed');
      });
    });
    this.logger.log(
      `worker ready (concurrency ${this.config.concurrency}, external APIs: ${this.config.externalApiMode})`,
    );
  }

  async onApplicationShutdown(): Promise<void> {
    // Lets the job in flight finish; an interrupted one is picked up again after restart
    await this.worker?.close();
  }
}

/**
 * The processing half. The MVP runs it in the API process with APP_ROLE=all; split it out with
 * APP_ROLE=worker, no code changes. Needs PipelineModule (imported by the app root).
 * Every external client is a provider with a DI token, so tests replace them with fakes.
 */
@Module({
  providers: [
    {
      // One fetch for every external API: live, record or replay (see http/recording-fetch.ts)
      provide: HTTP_FETCH,
      inject: [WORKER_CONFIG],
      useFactory: (c: WorkerConfig) =>
        createRecordingFetch(
          c.externalApiMode,
          c.fixturesDir ?? fileURLToPath(new URL('../fixtures/http', import.meta.url)),
        ),
    },
    {
      provide: ANTHROPIC,
      inject: [WORKER_CONFIG, HTTP_FETCH],
      useFactory: (c: WorkerConfig, fetchFn: typeof fetch) =>
        c.anthropicApiKey ? new Anthropic({ apiKey: c.anthropicApiKey, fetch: fetchFn }) : null,
    },
    {
      provide: TRACK_PARSER,
      inject: [ANTHROPIC],
      useFactory: (client: Anthropic | null) => (client ? new ClaudeTrackParser(client) : null),
    },
    {
      provide: ARBITER,
      inject: [ANTHROPIC],
      useFactory: (client: Anthropic | null) => (client ? new ClaudeArbiter(client) : null),
    },
    {
      provide: YOUTUBE_CLIENT,
      inject: [WORKER_CONFIG, HTTP_FETCH],
      useFactory: (c: WorkerConfig, fetchFn: typeof fetch) =>
        c.youtubeApiKey ? new YouTubeApi(c.youtubeApiKey, fetchFn) : null,
    },
    {
      provide: MUSICBRAINZ_CLIENT,
      inject: [WORKER_CONFIG, HTTP_FETCH, REDIS],
      useFactory: (c: WorkerConfig, fetchFn: typeof fetch, redis: Redis) =>
        c.musicbrainzContact
          ? new MusicBrainzApi(
              `TrackPort/0.3 ( ${c.musicbrainzContact} )`,
              new RedisRateLimiter(redis),
              fetchFn,
            )
          : null,
    },
    {
      provide: MatchingEngine,
      inject: [WORKER_CONFIG, DB, REDIS, YOUTUBE_CLIENT, MUSICBRAINZ_CLIENT, ARBITER],
      useFactory: (
        c: WorkerConfig,
        db: Database,
        redis: Redis,
        youtube: YouTubeClient | null,
        musicbrainz: MusicBrainzClient | null,
        arbiter: Arbiter | null,
      ) => {
        const logger = new Logger('MatchingEngine');
        return new MatchingEngine({
          mappings: new PgMappingStore(db, redis),
          youtube,
          musicbrainz,
          arbiter,
          quota: new YouTubeQuotaBudget(redis, {
            searchesPerDay: c.youtubeSearchesPerDay,
            unitsPerDay: c.youtubeUnitsPerDay,
          }),
          searchCache: redisSearchCache(redis),
          warn: (message, extra) => logger.warn(extra, message),
        });
      },
    },
    ConversionProcessor,
    ConversionWorker,
  ],
})
export class WorkerModule {}
