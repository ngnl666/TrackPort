import { Module } from '@nestjs/common';
import { MetricsController } from './metrics.controller.js';

/** Loaded for every APP_ROLE: a separate worker process has metrics of its own to report */
@Module({ controllers: [MetricsController] })
export class MetricsModule {}
