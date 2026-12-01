import { Logger, Module, type OnApplicationBootstrap } from '@nestjs/common';

/**
 * The processing half: BullMQ processors for parsing, matching and export register here (from week 2).
 * The MVP runs it in the API process with APP_ROLE=all; split it out with APP_ROLE=worker, no code changes.
 */
@Module({})
export class WorkerModule implements OnApplicationBootstrap {
  private readonly logger = new Logger(WorkerModule.name);

  onApplicationBootstrap(): void {
    this.logger.log('worker module ready (no processors registered yet)');
  }
}
