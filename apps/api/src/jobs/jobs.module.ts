import { Module } from '@nestjs/common';
import { JobAccessGuard } from './job-access.guard.js';
import { JobsController } from './jobs.controller.js';
import { JobsService } from './jobs.service.js';
import { QuotaService } from './quota.service.js';

@Module({
  controllers: [JobsController],
  providers: [JobsService, QuotaService, JobAccessGuard],
})
export class JobsModule {}
