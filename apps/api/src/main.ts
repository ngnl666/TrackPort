import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { runMigrations } from '@trackport/db';
import { AppModule } from './app.module.js';
import { configureApp } from './bootstrap.js';
import { loadEnv } from './config/env.js';

const env = loadEnv();
if (env.MIGRATE_ON_BOOT) await runMigrations(env.DATABASE_URL);

const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(env), {
  bufferLogs: true,
});
configureApp(app, env);
await app.listen(env.PORT, '0.0.0.0');
