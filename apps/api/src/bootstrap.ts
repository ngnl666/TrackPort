import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { json, type NextFunction, type Request, type Response } from 'express';
import { Logger } from 'nestjs-pino';
import { METRICS, type Metrics } from '@trackport/worker';
import type { Env } from './config/env.js';

/** Shared by main.ts and the e2e tests so tests run the same middleware */
export function configureApp(app: NestExpressApplication, env: Env): void {
  app.useLogger(app.get(Logger));
  // Production runs behind Caddy; trust one proxy hop for req.protocol / req.ip
  app.set('trust proxy', 1);
  app.use(cookieParser());
  // Request latency per route for /metrics. Streams (SSE) stay open for minutes and would only
  // blur the histogram; /health and /metrics are polled, not used
  const metrics = app.get<Metrics>(METRICS, { strict: false });
  app.use(function requestTimer(req: Request, res: Response, next: NextFunction) {
    const stop = metrics.httpSeconds.startTimer({ method: req.method });
    res.on('finish', () => {
      // Nest answers unknown paths from a catch-all route (/{*splat}); those count as unmatched
      const path = req.route?.path ? String(req.route.path) : '';
      const route = path && !path.includes('*') ? `${req.baseUrl}${path}` : 'unmatched';
      if (/\/events(\/|$)|^\/(health|metrics)$/.test(route)) return;
      stop({ route, status: String(res.statusCode) });
    });
    next();
  });
  // Screenshots make POST /jobs up to ~5.2 MB of JSON (3 x 1.3 MB, base64); every other route keeps Nest's 100 KB
  // limit. Named so Nest still registers its own global JSON parser (it skips one called
  // jsonParser), which then leaves the already-parsed /jobs body alone
  const jobsJson = json({ limit: '8mb' });
  app.use('/jobs', function jobsJsonParser(req: Request, res: Response, next: NextFunction) {
    jobsJson(req, res, next);
  });
  app.enableCors({ origin: env.WEB_PUBLIC_URL, credentials: true });
  app.enableShutdownHooks();
}
