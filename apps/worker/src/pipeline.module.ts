import { Global, Module, type DynamicModule } from '@nestjs/common';
import { BudgetService } from './budget.service.js';
import { WORKER_CONFIG, type WorkerConfig } from './config.js';
import { ConversionQueue } from './conversion-queue.js';
import { JobEventsService } from './job-events.service.js';

/**
 * What both halves share, loaded in every APP_ROLE: the api enqueues jobs, checks the daily
 * budget and streams events; the worker consumes the queue and writes events.
 */
@Global()
@Module({})
export class PipelineModule {
  static forRoot(config: WorkerConfig): DynamicModule {
    return {
      module: PipelineModule,
      providers: [
        { provide: WORKER_CONFIG, useValue: config },
        BudgetService,
        JobEventsService,
        ConversionQueue,
      ],
      exports: [WORKER_CONFIG, BudgetService, JobEventsService, ConversionQueue],
    };
  }
}
