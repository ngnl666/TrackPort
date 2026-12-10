import { Module, type DynamicModule } from '@nestjs/common';
import { PipelineModule, WorkerModule } from '@trackport/worker';
import { LoggerModule } from 'nestjs-pino';
import { AuthModule } from './auth/auth.module.js';
import { ConfigModule } from './config/config.module.js';
import type { Env } from './config/env.js';
import { EventsModule } from './events/events.module.js';
import { HealthModule } from './health/health.module.js';
import { DbModule } from './infra/db.module.js';
import { RedisModule } from './infra/redis.module.js';
import { JobsModule } from './jobs/jobs.module.js';
import { MeModule } from './me/me.module.js';
import { MetricsModule } from './metrics/metrics.module.js';

/**
 * APP_ROLE decides which modules this process loads:
 * - api: intake (HTTP, auth, SSE)
 * - worker: processing (BullMQ processors); keeps only /health for the healthcheck
 * - all: MVP default, both in one container to save memory
 */
@Module({})
export class AppModule {
  static forRoot(env: Env): DynamicModule {
    const servesApi = env.APP_ROLE !== 'worker';
    const runsWorker = env.APP_ROLE !== 'api';
    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot(env),
        LoggerModule.forRoot({
          pinoHttp: {
            level: env.LOG_LEVEL,
            transport: env.NODE_ENV === 'development' ? { target: 'pino-pretty' } : undefined,
            redact: ['req.headers.cookie', 'res.headers["set-cookie"]'],
            autoLogging: { ignore: (req) => req.url === '/health' },
          },
        }),
        DbModule,
        RedisModule,
        PipelineModule.forRoot({
          redisUrl: env.REDIS_URL,
          anthropicApiKey: env.ANTHROPIC_API_KEY,
          youtubeApiKey: env.YOUTUBE_API_KEY,
          claudeDailyBudgetUsd: env.CLAUDE_DAILY_BUDGET_USD,
          concurrency: env.WORKER_CONCURRENCY,
          queuePrefix: env.QUEUE_PREFIX,
          musicbrainzContact: env.MUSICBRAINZ_CONTACT,
          externalApiMode: env.EXTERNAL_API_MODE,
          fixturesDir: env.EXTERNAL_API_FIXTURES,
          youtubeSearchesPerDay: env.YOUTUBE_SEARCHES_PER_DAY,
          youtubeUnitsPerDay: env.YOUTUBE_UNITS_PER_DAY,
          googleClientId: env.GOOGLE_CLIENT_ID,
          googleClientSecret: env.GOOGLE_CLIENT_SECRET,
          tokenEncryptionKey: env.TOKEN_ENCRYPTION_KEY,
          spotifyClientId: env.SPOTIFY_CLIENT_ID,
          semanticCache: env.SEMANTIC_CACHE === 'on',
          modelCacheDir: env.MODEL_CACHE_DIR,
        }),
        HealthModule,
        MetricsModule,
        ...(servesApi ? [AuthModule, MeModule, EventsModule, JobsModule] : []),
        ...(runsWorker ? [WorkerModule] : []),
      ],
    };
  }
}
