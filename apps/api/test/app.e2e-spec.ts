import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { MeResponse, PingEvent, UsageResponse } from '@trackport/contracts';
import { createDb, type DbHandle, eq, runMigrations, users } from '@trackport/db';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { SESSION_COOKIE, SessionService } from '../src/auth/session.service.js';
import { configureApp } from '../src/bootstrap.js';
import { loadEnv } from '../src/config/env.js';

// Locally run `pnpm infra:up` first; CI uses service containers and passes DATABASE_URL / REDIS_URL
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
});

describe('API (e2e)', () => {
  let app: NestExpressApplication;
  let handle: DbHandle;
  let cookie: string;
  let userId: string;
  const googleSub = `e2e-${crypto.randomUUID()}`;

  beforeAll(async () => {
    await runMigrations(env.DATABASE_URL);
    handle = createDb(env.DATABASE_URL, { max: 1 });
    const [user] = await handle.db
      .insert(users)
      .values({ googleSub, email: 'e2e@example.com', name: 'E2E' })
      .returning();
    userId = user!.id;

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.forRoot(env)],
    }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ bufferLogs: true });
    configureApp(app, env);
    await app.listen(0);

    const token = await app.get(SessionService).signSession({ userId, role: 'user' });
    cookie = `${SESSION_COOKIE}=${token}`;
  });

  afterAll(async () => {
    await app?.close();
    await handle?.db.delete(users).where(eq(users.googleSub, googleSub));
    await handle?.close();
  });

  it('GET /health reports Postgres and Redis up', async () => {
    const res = await request(app.getHttpServer()).get('/health').expect(200);
    expect(res.body).toEqual({
      status: 'up',
      role: 'all',
      checks: { postgres: 'up', redis: 'up' },
    });
  });

  it('GET /me returns 401 without a session cookie', async () => {
    await request(app.getHttpServer()).get('/me').expect(401);
  });

  it('returns 401 for a forged session cookie', async () => {
    await request(app.getHttpServer())
      .get('/me')
      .set('Cookie', `${SESSION_COOKIE}=not-a-jwt`)
      .expect(401);
  });

  it('GET /me returns the signed-in user matching the contract', async () => {
    const res = await request(app.getHttpServer()).get('/me').set('Cookie', cookie).expect(200);
    const me = MeResponse.parse(res.body);
    expect(me).toMatchObject({ id: userId, email: 'e2e@example.com', role: 'user' });
  });

  it('GET /me/usage shows 10 remaining before any job this month', async () => {
    const res = await request(app.getHttpServer())
      .get('/me/usage')
      .set('Cookie', cookie)
      .expect(200);
    const usage = UsageResponse.parse(res.body);
    expect(usage).toMatchObject({ used: 0, limit: 10, remaining: 10 });
  });

  it('CORS allows only the web origin, with credentials', async () => {
    const res = await request(app.getHttpServer())
      .options('/me')
      .set('Origin', env.WEB_PUBLIC_URL)
      .set('Access-Control-Request-Method', 'GET');
    expect(res.headers['access-control-allow-origin']).toBe(env.WEB_PUBLIC_URL);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  it('GET /events/ping streams SSE events', async () => {
    const url = new URL('/events/ping', await app.getUrl());
    const controller = new AbortController();
    const res = await fetch(url, { headers: { cookie }, signal: controller.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);

    const reader = res.body!.getReader();
    let text = '';
    while (!text.includes('\n\n')) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    controller.abort();

    expect(text).toMatch(/^id: 0$/m);
    expect(text).toMatch(/^event: ping$/m);
    const data = text.match(/^data: (.*)$/m)?.[1];
    expect(PingEvent.parse(JSON.parse(data!))).toMatchObject({ seq: 0, userId });
  });

  it('GET /auth/google returns 503 when Google OAuth is not configured', async () => {
    await request(app.getHttpServer()).get('/auth/google').expect(503);
  });
});
