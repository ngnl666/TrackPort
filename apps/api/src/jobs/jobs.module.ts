import { Module } from '@nestjs/common';
import { JobAccessGuard } from './job-access.guard.js';
import { JobsController } from './jobs.controller.js';
import { JobsService } from './jobs.service.js';
import { QuotaService } from './quota.service.js';
import { JobShareController, ShareController } from './share.controller.js';
import { ShareService } from './share.service.js';

@Module({
  controllers: [JobsController, JobShareController, ShareController],
  providers: [JobsService, QuotaService, ShareService, JobAccessGuard],
})
export class JobsModule {}
