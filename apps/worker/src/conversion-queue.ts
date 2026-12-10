import { Inject, Injectable, Module, type OnApplicationShutdown } from '@nestjs/common';
import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { REDIS, WORKER_CONFIG, type WorkerConfig } from './config.js';

export const CONVERSION_QUEUE = 'conversion';

export interface ConversionJobData {
  jobId: string;
}

/**
 * Producer side, used by the api. BullMQ's job id is the conversion job id, so enqueueing the
 * same job twice is a no-op. Retries: 3 attempts with exponential backoff; each attempt resumes
 * where the last one stopped because the processor skips work already saved in Postgres.
 */
@Injectable()
export class ConversionQueue implements OnApplicationShutdown {
  private readonly queue: Queue<ConversionJobData>;

  constructor(@Inject(REDIS) redis: Redis, @Inject(WORKER_CONFIG) config: WorkerConfig) {
    this.queue = new Queue<ConversionJobData>(CONVERSION_QUEUE, {
      connection: redis,
      prefix: config.queuePrefix,
    });
  }

  async enqueue(jobId: string): Promise<void> {
    await this.queue.add(
      'convert',
      { jobId },
      {
        jobId,
        attempts: 3,
        backoff: { type: 'exponential', delay: 5_000 },
        removeOnComplete: { age: 24 * 60 * 60 },
        removeOnFail: { age: 7 * 24 * 60 * 60 },
      },
    );
  }

  /** Job counts by state, for the queue gauge in /metrics */
  async counts(): Promise<Record<string, number>> {
    return this.queue.getJobCounts('waiting', 'active', 'delayed', 'failed');
  }

  async onApplicationShutdown(): Promise<void> {
    await this.queue.close();
  }
}

/** Imported by the api in every role, so POST /jobs can enqueue even when APP_ROLE=api */
@Module({ providers: [ConversionQueue], exports: [ConversionQueue] })
export class ConversionQueueModule {}
