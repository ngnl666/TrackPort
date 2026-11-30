import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { Logger } from 'nestjs-pino';
import type { Env } from './config/env.js';

/** main.ts 與 e2e 測試共用，確保測試跑的是同一套 middleware */
export function configureApp(app: NestExpressApplication, env: Env): void {
  app.useLogger(app.get(Logger));
  // 正式環境在 Caddy 後面，req.protocol / req.ip 要信任一層 proxy
  app.set('trust proxy', 1);
  app.use(cookieParser());
  app.enableCors({ origin: env.WEB_PUBLIC_URL, credentials: true });
  app.enableShutdownHooks();
}
