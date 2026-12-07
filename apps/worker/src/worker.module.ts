import Anthropic from '@anthropic-ai/sdk';
import {
  Inject,
  Injectable,
  Logger,
  Module,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { Worker } from 'bullmq';
import { WORKER_CONFIG, type WorkerConfig } from './config.js';
import { CONVERSION_QUEUE, type ConversionJobData } from './conversion-queue.js';
import { ConversionProcessor } from './conversion.processor.js';
import { JobFailure } from './errors.js';
import { ClaudeTrackParser, TRACK_PARSER } from './llm/track-parser.js';
import { VIDEO_SEARCH, YouTubeVideoSearch } from './youtube/video-search.js';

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
      (job) => this.processor.process(job.data.jobId),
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
    this.logger.log(`worker ready (concurrency ${this.config.concurrency})`);
  }

  async onApplicationShutdown(): Promise<void> {
    // Lets the job in flight finish; an interrupted one is picked up again after restart
    await this.worker?.close();
  }
}

/**
 * The processing half. The MVP runs it in the API process with APP_ROLE=all; split it out with
 * APP_ROLE=worker, no code changes. Needs PipelineModule (imported by the app root).
 */
@Module({
  providers: [
    {
      provide: TRACK_PARSER,
      inject: [WORKER_CONFIG],
      useFactory: (c: WorkerConfig) =>
        c.anthropicApiKey
          ? new ClaudeTrackParser(new Anthropic({ apiKey: c.anthropicApiKey }))
          : null,
    },
    {
      provide: VIDEO_SEARCH,
      inject: [WORKER_CONFIG],
      useFactory: (c: WorkerConfig) =>
        c.youtubeApiKey ? new YouTubeVideoSearch(c.youtubeApiKey) : null,
    },
    ConversionProcessor,
    ConversionWorker,
  ],
})
export class WorkerModule {}
