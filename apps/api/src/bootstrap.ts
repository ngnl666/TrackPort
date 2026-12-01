import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { Logger } from 'nestjs-pino';
import type { Env } from './config/env.js';

/** Shared by main.ts and the e2e tests so tests run the same middleware */
export function configureApp(app: NestExpressApplication, env: Env): void {
  app.useLogger(app.get(Logger));
  // Production runs behind Caddy; trust one proxy hop for req.protocol / req.ip
  app.set('trust proxy', 1);
  app.use(cookieParser());
  app.enableCors({ origin: env.WEB_PUBLIC_URL, credentials: true });
  app.enableShutdownHooks();
}
