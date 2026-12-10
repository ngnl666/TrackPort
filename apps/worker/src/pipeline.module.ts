import { fileURLToPath } from 'node:url';
import { Global, Module, type DynamicModule } from '@nestjs/common';
import type { Database } from '@trackport/db';
import type { Redis } from 'ioredis';
import { YOUTUBE_CLIENT, YouTubeApi, type YouTubeClient } from './adapters/youtube.adapter.js';
import { BudgetService } from './budget.service.js';
import { DB, REDIS, WORKER_CONFIG, type WorkerConfig } from './config.js';
import { ConversionQueue } from './conversion-queue.js';
import { ExportQueue } from './export/export-queue.js';
import { createRecordingFetch, HTTP_FETCH } from './http/recording-fetch.js';
import { JobEventsService } from './job-events.service.js';
import { instrumentFetch, METRICS, Metrics } from './metrics.js';
import { MAPPING_STORE, PgMappingStore, type MappingStore } from './matching/mapping-store.js';
import { YOUTUBE_QUOTA, YouTubeQuotaBudget } from './matching/quota-budget.js';
import { GOOGLE_TOKENS, GoogleTokenStore } from './oauth/google-tokens.js';
import { SPOTIFY_TOKENS, SpotifyTokenStore } from './oauth/spotify-tokens.js';
import { TokenCipher } from './oauth/token-cipher.js';
import { TrackReviewService } from './review/track-review.service.js';

/**
 * What both halves share, loaded in every APP_ROLE: the api enqueues jobs, checks the daily
 * budget, streams events, applies manual review and stores YouTube tokens; the worker consumes
 * the queues and writes events. External clients are providers with DI tokens, so tests
 * replace them with fakes.
 */
@Global()
@Module({})
export class PipelineModule {
  static forRoot(config: WorkerConfig): DynamicModule {
    const shared = [
      WORKER_CONFIG,
      HTTP_FETCH,
      YOUTUBE_CLIENT,
      YOUTUBE_QUOTA,
      MAPPING_STORE,
      GOOGLE_TOKENS,
      SPOTIFY_TOKENS,
      METRICS,
      BudgetService,
      JobEventsService,
      ConversionQueue,
      ExportQueue,
      TrackReviewService,
    ];
    return {
      module: PipelineModule,
      providers: [
        { provide: WORKER_CONFIG, useValue: config },
        {
          provide: METRICS,
          inject: [YOUTUBE_QUOTA, BudgetService, ConversionQueue, ExportQueue],
          useFactory: (
            quota: YouTubeQuotaBudget,
            budget: BudgetService,
            conversions: ConversionQueue,
            exports: ExportQueue,
          ) =>
            new Metrics({
              youtubeQuota: () => quota.usage(),
              youtubeLimits: {
                searchesPerDay: config.youtubeSearchesPerDay,
                unitsPerDay: config.youtubeUnitsPerDay,
              },
              claudeSpentTodayUsd: () => budget.spentTodayUsd(),
              claudeBudgetUsd: config.claudeDailyBudgetUsd,
              queueCounts: async () => ({
                conversion: await conversions.counts(),
                export: await exports.counts(),
              }),
            }),
        },
        {
          // One fetch for the read-only APIs: live, record or replay (see http/recording-fetch.ts),
          // counted in /metrics
          provide: HTTP_FETCH,
          inject: [METRICS],
          useFactory: (metrics: Metrics) =>
            instrumentFetch(
              createRecordingFetch(
                config.externalApiMode,
                config.fixturesDir ?? fileURLToPath(new URL('../fixtures/http', import.meta.url)),
              ),
              metrics,
            ),
        },
        {
          provide: YOUTUBE_CLIENT,
          inject: [HTTP_FETCH],
          useFactory: (fetchFn: typeof fetch) =>
            config.youtubeApiKey ? new YouTubeApi(config.youtubeApiKey, fetchFn) : null,
        },
        {
          provide: YOUTUBE_QUOTA,
          inject: [REDIS],
          useFactory: (redis: Redis) =>
            new YouTubeQuotaBudget(redis, {
              searchesPerDay: config.youtubeSearchesPerDay,
              unitsPerDay: config.youtubeUnitsPerDay,
            }),
        },
        {
          provide: MAPPING_STORE,
          inject: [DB, REDIS],
          useFactory: (db: Database, redis: Redis) => new PgMappingStore(db, redis),
        },
        {
          // Null when export is not configured; the api then answers 503 instead of connecting
          provide: GOOGLE_TOKENS,
          inject: [DB, METRICS],
          useFactory: (db: Database, metrics: Metrics) =>
            config.tokenEncryptionKey && config.googleClientId && config.googleClientSecret
              ? new GoogleTokenStore(
                  db,
                  new TokenCipher(config.tokenEncryptionKey),
                  { clientId: config.googleClientId, clientSecret: config.googleClientSecret },
                  instrumentFetch(fetch, metrics),
                )
              : null,
        },
        {
          // Null unless both the encryption key and a Spotify app (client id) are set
          provide: SPOTIFY_TOKENS,
          inject: [DB, METRICS],
          useFactory: (db: Database, metrics: Metrics) =>
            config.tokenEncryptionKey && config.spotifyClientId
              ? new SpotifyTokenStore(
                  db,
                  new TokenCipher(config.tokenEncryptionKey),
                  config.spotifyClientId,
                  instrumentFetch(fetch, metrics),
                )
              : null,
        },
        {
          provide: TrackReviewService,
          inject: [DB, MAPPING_STORE, YOUTUBE_CLIENT, YOUTUBE_QUOTA],
          useFactory: (
            db: Database,
            mappings: MappingStore,
            youtube: YouTubeClient | null,
            quota: YouTubeQuotaBudget,
          ) => new TrackReviewService(db, mappings, youtube, quota),
        },
        BudgetService,
        JobEventsService,
        ConversionQueue,
        ExportQueue,
      ],
      exports: shared,
    };
  }
}
