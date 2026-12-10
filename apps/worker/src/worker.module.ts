import Anthropic from '@anthropic-ai/sdk';
import {
  Inject,
  Injectable,
  Logger,
  Module,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { DelayedError, Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';
import { MUSICBRAINZ_CLIENT, MusicBrainzApi } from './adapters/musicbrainz.adapter.js';
import {
  SPOTIFY_CLIENTS,
  SpotifyApi,
  SpotifyPause,
  type SpotifyClientFactory,
} from './adapters/spotify.adapter.js';
import type { MusicBrainzClient } from './adapters/musicbrainz.adapter.js';
import { YOUTUBE_CLIENT, type YouTubeClient } from './adapters/youtube.adapter.js';
import {
  YOUTUBE_PLAYLISTS,
  YouTubePlaylistApi,
  type PlaylistClientFactory,
} from './adapters/youtube-playlists.js';
import { REDIS, WORKER_CONFIG, type WorkerConfig } from './config.js';
import { instrumentFetch, METRICS, type Metrics } from './metrics.js';
import { CONVERSION_QUEUE, type ConversionJobData } from './conversion-queue.js';
import { ConversionProcessor } from './conversion.processor.js';
import { JobFailure, QuotaExhausted } from './errors.js';
import { EXPORT_QUEUE } from './export/export-queue.js';
import { ExportProcessor, type ExportJobData } from './export/export.processor.js';
import { HTTP_FETCH } from './http/recording-fetch.js';
import { ARBITER, ClaudeArbiter, type Arbiter } from './llm/arbiter.js';
import { ClaudeScreenshotParser, SCREENSHOT_PARSER } from './llm/screenshot-parser.js';
import { ClaudeTrackParser, TRACK_PARSER } from './llm/track-parser.js';
import { EMBEDDER, LocalEmbedder, type Embedder } from './matching/embedding.service.js';
import { MAPPING_STORE, type MappingStore } from './matching/mapping-store.js';
import { MatchingEngine, redisSearchCache, type QuotaBudget } from './matching/matching-engine.js';
import { nextQuotaReset, YOUTUBE_QUOTA } from './matching/quota-budget.js';
import { RedisRateLimiter } from './matching/rate-limiter.js';
import { RedisJudgeCache } from './matching/semantic-cache.service.js';
import { GOOGLE_TOKENS, type GoogleTokenStore } from './oauth/google-tokens.js';
import { SPOTIFY_TOKENS, type SpotifyTokenStore } from './oauth/spotify-tokens.js';

const ANTHROPIC = Symbol('trackport.anthropic');

interface QueueHandlers<T> {
  process(data: T): Promise<void>;
  /** Called once BullMQ gives up (attempts used up, or a JobFailure) */
  fail(jobId: string, err: Error, data: T): Promise<void>;
  waitForQuota(jobId: string, until: number, service: QuotaExhausted['service']): Promise<void>;
}

/**
 * Runs one BullMQ worker. A QuotaExhausted is not a failure: the job is parked until the
 * YouTube quota resets and resumes where it stopped, without using up a retry.
 */
function runQueue<T extends { jobId: string }>(
  name: string,
  config: WorkerConfig,
  handlers: QueueHandlers<T>,
  logger: Logger,
): Worker<T> {
  const worker = new Worker<T>(
    name,
    async (job: Job<T>, token?: string) => {
      try {
        await handlers.process(job.data);
      } catch (err) {
        if (!(err instanceof QuotaExhausted)) throw err;
        const until = err.until ?? nextQuotaReset();
        await handlers.waitForQuota(job.data.jobId, until, err.service);
        await job.moveToDelayed(until, token);
        throw new DelayedError();
      }
    },
    // A blocking connection of its own, as BullMQ requires for workers
    {
      connection: { url: config.redisUrl, maxRetriesPerRequest: null },
      concurrency: config.concurrency,
      prefix: config.queuePrefix,
    },
  );
  worker.on('failed', (job, err) => {
    if (!job) return;
    const finalAttempt = err instanceof JobFailure || job.attemptsMade >= (job.opts.attempts ?? 1);
    if (!finalAttempt) {
      logger.warn({ jobId: job.data.jobId, err: err.message }, `${name}: attempt failed, retrying`);
      return;
    }
    void handlers.fail(job.data.jobId, err, job.data).catch((e: unknown) => {
      logger.error({ jobId: job.data.jobId, err: e }, `${name}: could not mark job failed`);
    });
  });
  return worker;
}

/** Runs the conversion and export workers inside this process */
@Injectable()
class QueueWorkers implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('QueueWorkers');
  private workers: Worker[] = [];

  constructor(
    @Inject(WORKER_CONFIG) private readonly config: WorkerConfig,
    @Inject(ConversionProcessor) private readonly conversion: ConversionProcessor,
    @Inject(ExportProcessor) private readonly exporter: ExportProcessor,
    @Inject(EMBEDDER) private readonly embedder: Embedder | null,
  ) {}

  onApplicationBootstrap(): void {
    // Load the embedding model in the background: the first unsure match should not wait for
    // it, and a failure (no network on the first download) only turns the cache off for now
    if (this.embedder instanceof LocalEmbedder) {
      const started = Date.now();
      this.embedder.warmUp().then(
        () => this.logger.log(`embedding model ready in ${Date.now() - started} ms`),
        (err: unknown) => this.logger.warn({ err }, 'embedding model failed to load'),
      );
    }
    this.workers = [
      runQueue<ConversionJobData>(
        CONVERSION_QUEUE,
        this.config,
        {
          process: (d) => this.conversion.process(d.jobId),
          fail: (id, err) => this.conversion.fail(id, err),
          waitForQuota: (id, until) => this.conversion.waitForQuota(id, until),
        },
        this.logger,
      ),
      runQueue<ExportJobData>(EXPORT_QUEUE, this.config, this.exporter, this.logger),
    ];
    this.logger.log(
      `workers ready (concurrency ${this.config.concurrency}, external APIs: ${this.config.externalApiMode})`,
    );
  }

  async onApplicationShutdown(): Promise<void> {
    // Lets the jobs in flight finish; an interrupted one is picked up again after restart
    await Promise.all(this.workers.map((w) => w.close()));
  }
}

/**
 * The processing half. The MVP runs it in the API process with APP_ROLE=all; split it out with
 * APP_ROLE=worker, no code changes. Needs PipelineModule (imported by the app root), which
 * provides the shared clients (YouTube, quota budget, mapping table, tokens).
 */
@Module({
  providers: [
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
      provide: SCREENSHOT_PARSER,
      inject: [ANTHROPIC],
      useFactory: (client: Anthropic | null) =>
        client ? new ClaudeScreenshotParser(client) : null,
    },
    {
      provide: ARBITER,
      inject: [ANTHROPIC],
      useFactory: (client: Anthropic | null) => (client ? new ClaudeArbiter(client) : null),
    },
    {
      provide: MUSICBRAINZ_CLIENT,
      inject: [WORKER_CONFIG, HTTP_FETCH, REDIS],
      useFactory: (c: WorkerConfig, fetchFn: typeof fetch, redis: Redis) =>
        c.musicbrainzContact
          ? new MusicBrainzApi(
              `TrackPort/0.4 ( ${c.musicbrainzContact} )`,
              new RedisRateLimiter(redis),
              fetchFn,
            )
          : null,
    },
    {
      // Spotify as the user: catalog lookups and playlist writes. The real network, never
      // recorded or replayed, like the YouTube writes
      provide: SPOTIFY_CLIENTS,
      inject: [SPOTIFY_TOKENS, REDIS, METRICS],
      useFactory: (
        tokens: SpotifyTokenStore | null,
        redis: Redis,
        metrics: Metrics,
      ): SpotifyClientFactory | null => {
        if (!tokens) return null;
        const pause = new SpotifyPause(redis);
        const fetchFn = instrumentFetch(fetch, metrics);
        return (userId) => new SpotifyApi(userId, tokens, pause, fetchFn);
      },
    },
    {
      // Writes use the user's own token and the real network (never recorded or replayed)
      provide: YOUTUBE_PLAYLISTS,
      inject: [GOOGLE_TOKENS, METRICS],
      useFactory: (
        tokens: GoogleTokenStore | null,
        metrics: Metrics,
      ): PlaylistClientFactory | null =>
        tokens
          ? (userId) => new YouTubePlaylistApi(userId, tokens, instrumentFetch(fetch, metrics))
          : null,
    },
    {
      provide: EMBEDDER,
      inject: [WORKER_CONFIG],
      useFactory: (c: WorkerConfig): Embedder | null =>
        c.semanticCache ? new LocalEmbedder(undefined, c.modelCacheDir) : null,
    },
    {
      provide: MatchingEngine,
      inject: [
        REDIS,
        MAPPING_STORE,
        YOUTUBE_CLIENT,
        MUSICBRAINZ_CLIENT,
        ARBITER,
        YOUTUBE_QUOTA,
        EMBEDDER,
        METRICS,
      ],
      useFactory: (
        redis: Redis,
        mappings: MappingStore,
        youtube: YouTubeClient | null,
        musicbrainz: MusicBrainzClient | null,
        arbiter: Arbiter | null,
        quota: QuotaBudget,
        embedder: Embedder | null,
        metrics: Metrics,
      ) => {
        const logger = new Logger('MatchingEngine');
        return new MatchingEngine({
          mappings,
          youtube,
          musicbrainz,
          arbiter,
          quota,
          searchCache: redisSearchCache(redis),
          judgeCache: embedder ? new RedisJudgeCache(redis, embedder) : null,
          onCache: (layer, hit) => metrics.cache(layer, hit),
          warn: (message, extra) => logger.warn(extra, message),
        });
      },
    },
    ConversionProcessor,
    ExportProcessor,
    QueueWorkers,
  ],
})
export class WorkerModule {}
