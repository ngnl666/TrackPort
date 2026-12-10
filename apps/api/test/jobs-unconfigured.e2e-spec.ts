import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { JobResponse, UsageResponse } from '@trackport/contracts';
import { createDb, eq, runMigrations, users, type DbHandle } from '@trackport/db';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { SESSION_COOKIE, SessionService } from '../src/auth/session.service.js';
import { configureApp } from '../src/bootstrap.js';
import { loadEnv } from '../src/config/env.js';

// No ANTHROPIC_API_KEY / YOUTUBE_API_KEY and no provider overrides: the real wiring, as on a
// fresh checkout. Jobs must fail cleanly with a clear message and give the quota back.
const env = loadEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL:
    process.env.DATABASE_URL ?? 'postgres://trackport:trackport@localhost:5432/trackport',
  REDIS_URL: process.env.REDIS_URL ?? 'redis://localhost:6379',
  API_PUBLIC_URL: 'http://localhost:4000',
  WEB_PUBLIC_URL: 'http://localhost:3000',
  SESSION_SECRET: 'e2e-session-secret-that-is-long-enough',
  // The real embedding model is tested on its own (semantic-cache.e2e-spec.ts)
  SEMANTIC_CACHE: 'off',
  QUEUE_PREFIX: 'e2e',
});

describe('Jobs without API keys (e2e)', () => {
  let app: NestExpressApplication;
  let handle: DbHandle;
  let cookie: string;
  const googleSub = `e2e-${crypto.randomUUID()}`;

  beforeAll(async () => {
    await runMigrations(env.DATABASE_URL);
    handle = createDb(env.DATABASE_URL, { max: 1 });
    const [user] = await handle.db
      .insert(users)
      .values({ googleSub, email: 'unconfigured@example.com' })
      .returning();
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.forRoot(env)],
    }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ bufferLogs: true });
    configureApp(app, env);
    await app.listen(0);
    const token = await app.get(SessionService).signSession({ userId: user!.id, role: 'user' });
    cookie = `${SESSION_COOKIE}=${token}`;
  });

  afterAll(async () => {
    await app?.close();
    await handle?.db.delete(users).where(eq(users.googleSub, googleSub));
    await handle?.close();
  });

  it('fails the job with parser_not_configured and refunds the quota', async () => {
    const res = await request(app.getHttpServer())
      .post('/jobs')
      .set('Cookie', cookie)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ sourceType: 'text', text: '周杰倫 - 晴天' })
      .expect(202);

    let job: JobResponse | undefined;
    for (let i = 0; i < 100 && job?.status !== 'failed'; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const got = await request(app.getHttpServer())
        .get(`/jobs/${res.body.jobId}`)
        .set('Cookie', cookie);
      job = JobResponse.parse(got.body);
    }
    expect(job).toMatchObject({ status: 'failed', error: '伺服器尚未設定 ANTHROPIC_API_KEY' });

    const usage = await request(app.getHttpServer()).get('/me/usage').set('Cookie', cookie);
    expect(UsageResponse.parse(usage.body).used).toBe(0);
  });
});
