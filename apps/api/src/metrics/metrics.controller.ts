import { Controller, Get, Inject, Res } from '@nestjs/common';
import { METRICS, type Metrics } from '@trackport/worker';
import type { Response } from 'express';

/**
 * Prometheus metrics (spec: GET /metrics). Not public: Caddy answers 404 for /metrics on the
 * API domain, and Grafana Alloy scrapes backend:4000/metrics inside the Docker network.
 */
@Controller('metrics')
export class MetricsController {
  constructor(@Inject(METRICS) private readonly metrics: Metrics) {}

  @Get()
  async render(@Res() res: Response): Promise<void> {
    res.setHeader('content-type', this.metrics.contentType);
    res.send(await this.metrics.render());
  }
}
