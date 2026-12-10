import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { REDIS, WORKER_CONFIG, type WorkerConfig } from '../config.js';
import type { ExportJobData } from './export.processor.js';

export const EXPORT_QUEUE = 'export';

/**
 * Producer side of exports, used by the api. Duplicate exports are stopped before this, by the
 * conditional done -> exporting update, so each export gets a fresh BullMQ id (a reused id
 * would be ignored while the previous one is still kept for 24 hours).
 */
@Injectable()
export class ExportQueue implements OnApplicationShutdown {
  private readonly queue: Queue<ExportJobData>;

  constructor(@Inject(REDIS) redis: Redis, @Inject(WORKER_CONFIG) config: WorkerConfig) {
    this.queue = new Queue<ExportJobData>(EXPORT_QUEUE, {
      connection: redis,
      prefix: config.queuePrefix,
    });
  }

  async enqueue(data: ExportJobData): Promise<void> {
    await this.queue.add('export', data, {
      jobId: `${data.jobId}-${Date.now()}`,
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: { age: 24 * 60 * 60 },
      removeOnFail: { age: 7 * 24 * 60 * 60 },
    });
  }

  /** Job counts by state, for the queue gauge in /metrics */
  async counts(): Promise<Record<string, number>> {
    return this.queue.getJobCounts('waiting', 'active', 'delayed', 'failed');
  }

  async onApplicationShutdown(): Promise<void> {
    await this.queue.close();
  }
}
