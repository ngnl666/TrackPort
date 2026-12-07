import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  budgetDay,
  CreateJobResponse,
  JobResponse,
  quotaPeriod,
  UsageResponse,
} from '@trackport/contracts';
import {
  createDb,
  eq,
  llmCalls,
  runMigrations,
  usageCounters,
  users,
  type DbHandle,
} from '@trackport/db';
import {
  JobFailure,
  TRACK_PARSER,
  VIDEO_SEARCH,
  type ParsedTrack,
  type TrackParser,
  type VideoSearch,
} from '@trackport/worker';
import type { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { SESSION_COOKIE, SessionService } from '../src/auth/session.service.js';
import { configureApp } from '../src/bootstrap.js';
import { loadEnv } from '../src/config/env.js';
import { REDIS } from '../src/infra/tokens.js';

const env = loadEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL:
    process.env.DATABASE_URL ?? 'postgres://trackport:trackport@localhost:5432/trackport',
  REDIS_URL: process.env.REDIS_URL ?? 'redis://localhost:6379',
  API_PUBLIC_URL: 'http://localhost:4000',
  WEB_PUBLIC_URL: 'http://localhost:3000',
  SESSION_SECRET: 'e2e-session-secret-that-is-long-enough',
  QUEUE_PREFIX: 'e2e',
  CLAUDE_DAILY_BUDGET_USD: '1',
});

/** Claude stand-in: one track per line, "artist - title"; "BOOM" fails like an outage would */
const fakeParser: TrackParser = {
  async parseText(text) {
    if (text.includes('BOOM')) throw new JobFailure('test_outage', '測試用的系統錯誤', true);
    const tracks: ParsedTrack[] = text.split('\n').map((raw) => {
      const [artist, title] = raw.split(' - ');
      return { raw, artist: artist ?? null, title: title ?? raw, version: null, confidence: 0.9 };
    });
    return {
      tracks,
      call: {
        model: 'claude-haiku-5-5',
        inputTokens: 500,
        outputTokens: 100,
        costUsd: 0.0001,
        latencyMs: 5,
      },
    };
  },
};

/** YouTube stand-in: finds everything except titles containing "nothing" */
const fakeSearch: VideoSearch = {
  async first(query) {
    if (query.includes('nothing')) return null;
    const videoId = Buffer.from(query).toString('base64url').slice(0, 11);
    return { videoId, title: `${query} (Official MV)`, channel: 'Label' };
  },
};

describe('Jobs (e2e)', () => {
  let app: NestExpressApplication;
  let handle: DbHandle;
  let redis: Redis;
  let cookie: string;
  let otherCookie: string;
  let userId: string;
  const subs = [`e2e-${crypto.randomUUID()}`, `e2e-${crypto.randomUUID()}`];
  const budgetKey = `budget:claude:${budgetDay()}`;
  let savedBudget: string | null;

  const http = () => request(app.getHttpServer());
  const post = (text: string, key = crypto.randomUUID(), c = cookie) =>
    http()
      .post('/jobs')
      .set('Cookie', c)
      .set('Idempotency-Key', key)
      .send({ sourceType: 'text', text });

  async function waitForEnd(jobId: string): Promise<JobResponse> {
    for (let i = 0; i < 100; i++) {
      const res = await http().get(`/jobs/${jobId}`).set('Cookie', cookie).expect(200);
      const job = JobResponse.parse(res.body);
      if (job.status === 'done' || job.status === 'failed') return job;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`job ${jobId} did not finish`);
  }

  const used = async () =>
    UsageResponse.parse((await http().get('/me/usage').set('Cookie', cookie).expect(200)).body)
      .used;

  beforeAll(async () => {
    await runMigrations(env.DATABASE_URL);
    handle = createDb(env.DATABASE_URL, { max: 1 });
    const created = await handle.db
      .insert(users)
      .values(subs.map((googleSub, i) => ({ googleSub, email: `jobs${i}@example.com` })))
      .returning();
    userId = created[0]!.id;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule.forRoot(env)] })
      .overrideProvider(TRACK_PARSER)
      .useValue(fakeParser)
      .overrideProvider(VIDEO_SEARCH)
      .useValue(fakeSearch)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ bufferLogs: true });
    configureApp(app, env);
    await app.listen(0);

    redis = app.get<Redis>(REDIS);
    savedBudget = await redis.get(budgetKey);
    const sessions = app.get(SessionService);
    cookie = `${SESSION_COOKIE}=${await sessions.signSession({ userId, role: 'user' })}`;
    otherCookie = `${SESSION_COOKIE}=${await sessions.signSession({ userId: created[1]!.id, role: 'user' })}`;
  });

  afterAll(async () => {
    if (savedBudget === null) await redis?.del(budgetKey);
    else await redis?.set(budgetKey, savedBudget);
    await app?.close();
    // llm_calls survive a user delete (SET NULL) by design; remove the fake calls explicitly
    // so they do not show up in the dev database's cost numbers
    if (userId) await handle?.db.delete(llmCalls).where(eq(llmCalls.userId, userId));
    for (const googleSub of subs)
      await handle?.db.delete(users).where(eq(users.googleSub, googleSub));
    await handle?.close();
  });

  it('rejects a job without an Idempotency-Key', async () => {
    const res = await http()
      .post('/jobs')
      .set('Cookie', cookie)
      .send({ sourceType: 'text', text: 'a - b' })
      .expect(400);
    expect(res.body.code).toBe('idempotency_key_required');
  });

  it('rejects more than 50 lines before charging the quota', async () => {
    const text = Array.from({ length: 51 }, (_, i) => `Artist - Song ${i}`).join('\n');
    const res = await post(text).expect(400);
    expect(res.body.code).toBe('invalid_request');
    expect(await used()).toBe(0);
  });

  let jobId: string;
  const key = crypto.randomUUID();

  it('parses, matches and finishes a job, charging one quota slot', async () => {
    const res = await post(
      '周杰倫 - 晴天\nQueen - Bohemian Rhapsody\nNobody - nothing here',
      key,
    ).expect(202);
    jobId = CreateJobResponse.parse(res.body).jobId;

    const job = await waitForEnd(jobId);
    expect(job.status).toBe('done');
    expect(job.tracks.map((t) => [t.artist, t.title, t.status])).toEqual([
      ['周杰倫', '晴天', 'matched'],
      ['Queen', 'Bohemian Rhapsody', 'matched'],
      ['Nobody', 'nothing here', 'failed'],
    ]);
    expect(job.tracks[0]!.songlinkUrl).toBe(
      `https://song.link/y/${job.tracks[0]!.youtube!.videoId}`,
    );
    expect(await used()).toBe(1);

    const calls = await handle.db.select().from(llmCalls).where(eq(llmCalls.jobId, jobId));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      purpose: 'parse_text',
      model: 'claude-haiku-5-5',
      inputTokens: 500,
    });
  });

  it('returns the same job for a replayed Idempotency-Key without charging again', async () => {
    const res = await post('周杰倫 - 晴天', key).expect(202);
    expect(res.headers['idempotent-replayed']).toBe('true');
    expect(res.body.jobId).toBe(jobId);
    expect(await used()).toBe(1);
  });

  it('replays the whole job over SSE, ending with status done', async () => {
    const res = await fetch(new URL(`/jobs/${jobId}/events`, await app.getUrl()), {
      headers: { cookie },
    });
    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    const text = await res.text(); // the server ends the stream after the terminal event
    const types = [...text.matchAll(/^event: (\w+)$/gm)].map((m) => m[1]);
    expect(types).toEqual(['status', 'tracks', 'status', 'track', 'track', 'track', 'status']);
    expect(text).toMatch(/"status":"done"/);

    // Resuming after the 4th event only sends what came later
    const fourthId = [...text.matchAll(/^id: (.+)$/gm)][3]![1]!;
    const resumed = await fetch(new URL(`/jobs/${jobId}/events`, await app.getUrl()), {
      headers: { cookie, 'last-event-id': fourthId },
    }).then((r) => r.text());
    expect([...resumed.matchAll(/^event: (\w+)$/gm)].map((m) => m[1])).toEqual([
      'track',
      'track',
      'status',
    ]);
  });

  it('exports a CSV with a BOM, song.link URLs and a download name', async () => {
    const res = await http().get(`/jobs/${jobId}/export/csv`).set('Cookie', cookie).expect(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="trackport-${jobId.slice(0, 8)}.csv"`,
    );
    expect(res.text.charCodeAt(0)).toBe(0xfeff);
    expect(res.text).toContain('https://song.link/y/');
    expect(res.text.trim().split('\r\n')).toHaveLength(4);
  });

  it('hides a job from other users with 404, including its events and CSV', async () => {
    await http().get(`/jobs/${jobId}`).set('Cookie', otherCookie).expect(404);
    await http().get(`/jobs/${jobId}/events`).set('Cookie', otherCookie).expect(404);
    await http().get(`/jobs/${jobId}/export/csv`).set('Cookie', otherCookie).expect(404);
    await http().get('/jobs/not-a-uuid').set('Cookie', cookie).expect(404);
  });

  it('marks a job failed and refunds the quota when the failure is on our side', async () => {
    const before = await used();
    const res = await post('BOOM - outage').expect(202);
    const job = await waitForEnd(res.body.jobId);
    expect(job).toMatchObject({ status: 'failed', error: '測試用的系統錯誤' });
    expect(await used()).toBe(before);
  });

  it('answers 503 once the site-wide daily Claude budget is spent', async () => {
    await redis.set(budgetKey, String(5 * 1_000_000)); // $5 spent, budget is $1
    const before = await used();
    const res = await post('a - b').expect(503);
    expect(res.body.code).toBe('daily_budget_exhausted');
    expect(await used()).toBe(before);
    if (savedBudget === null) await redis.del(budgetKey);
    else await redis.set(budgetKey, savedBudget);
  });

  it('answers 429 with the reset date once the monthly quota is used up', async () => {
    const { period, resetsAt } = quotaPeriod();
    await handle.db
      .insert(usageCounters)
      .values({ userId, period, jobsUsed: 10 })
      .onConflictDoUpdate({
        target: [usageCounters.userId, usageCounters.period],
        set: { jobsUsed: 10 },
      });
    const res = await post('a - b').expect(429);
    expect(res.body).toMatchObject({ code: 'quota_exhausted', resetsAt });
    expect(await used()).toBe(10);
  });
});
