import 'reflect-metadata';
import { createHash } from 'node:crypto';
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
  canonicalTracks,
  conversionJobs,
  createDb,
  eq,
  llmCalls,
  runMigrations,
  sql,
  usageCounters,
  users,
  type DbHandle,
} from '@trackport/db';
import {
  CONVERSION_QUEUE,
  failures,
  JobFailure,
  IMAGE_PROMPT_VERSION,
  quotaDay,
  SCREENSHOT_PARSER,
  TRACK_PARSER,
  YOUTUBE_CLIENT,
  type ParsedTrack,
  type ScreenshotParser,
  type TrackParser,
  type YouTubeClient,
} from '@trackport/worker';
import { Queue } from 'bullmq';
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
  // The real embedding model is tested on its own (semantic-cache.e2e-spec.ts)
  SEMANTIC_CACHE: 'off',
  QUEUE_PREFIX: 'e2e',
  CLAUDE_DAILY_BUDGET_USD: '1',
});

/**
 * Claude stand-in: one track per line, "artist - title". "BOOM" fails like a configuration
 * problem would (no retry); "FLAKY" like an overloaded API (retried), "FLAKY-ONCE" only on the
 * first attempt. `parseCalls` counts the calls per text
 */
const parseCalls = new Map<string, number>();
const fakeParser: TrackParser = {
  async parseText(text) {
    const call = (parseCalls.get(text) ?? 0) + 1;
    parseCalls.set(text, call);
    if (text.includes('BOOM')) throw new JobFailure('test_outage', '測試用的系統錯誤', true);
    if (text.includes('FLAKY-ONCE') ? call === 1 : text.includes('FLAKY')) {
      throw new Error('529 overloaded_error');
    }
    const tracks: ParsedTrack[] = text.split('\n').map((raw) => {
      // Playlist lines end in "[channel: ...]"; raw keeps it, like the real parser
      const [artist, title] = raw.replace(/ \[channel: [^\]]*\]$/, '').split(' - ');
      return {
        raw,
        artist: artist ?? null,
        artistAliases: [],
        title: title ?? raw,
        titleAliases: [],
        version: null,
        confidence: 0.9,
      };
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

/**
 * Every song in this file carries RUN, so the shared mapping table never mixes test data with
 * real songs, and afterAll can remove exactly what this run created.
 */
/** The test users' monthly job quota */
const QUOTA = 20;

const RUN = `e2e${crypto.randomUUID().slice(0, 8)}`;

/**
 * YouTube stand-in. "nothing" finds no video; "vague" finds only an unrelated video (the rule
 * cannot accept it, and there is no Claude in this test, so it goes to review); anything else
 * finds its official video. Counts searches for the mapping-table acceptance test.
 */
let searches = 0;
const fakeYouTube: YouTubeClient = {
  async search(query) {
    searches++;
    if (query.includes('nothing')) return [];
    if (query.includes('vague'))
      return [{ videoId: 'unrelated01', title: 'Top 10 cats', channel: 'Pets' }];
    const videoId = Buffer.from(query).toString('base64url').slice(0, 11);
    return [{ videoId, title: `${query} (Official MV)`, channel: 'Label' }];
  },
  async durations() {
    return new Map();
  },
  async video() {
    return null;
  },
  async playlistPage(playlistId, pageToken) {
    if (playlistId === 'PLe2emissing01') throw failures.playlistNotFound(new Error('404'));
    if (playlistId === 'PLe2eempty0001') return { items: [], nextPageToken: null };
    // Two pages, so the test also covers paging
    return pageToken === null
      ? {
          items: [
            {
              videoId: 'plsrc000001',
              title: `Alpha - first song ${RUN}`,
              channel: 'Alpha - Topic',
            },
          ],
          nextPageToken: 'page2',
        }
      : {
          items: [{ videoId: 'plsrc000002', title: `Beta - second song ${RUN}`, channel: 'Beta' }],
          nextPageToken: null,
        };
  },
};

/** Sonnet stand-in: every screenshot shows the same two songs; counts the calls */
let screenshotCalls = 0;
const fakeScreenshots: ScreenshotParser = {
  async parseImages(images) {
    screenshotCalls++;
    return {
      tracks: images.flatMap((_, i) =>
        (['Alpha - shot song', 'Beta - shot song'] as const).map((raw) => ({
          raw: `${raw} ${i + 1} ${RUN}`,
          artist: raw.split(' - ')[0]!,
          artistAliases: [],
          title: `${raw.split(' - ')[1]} ${i + 1} ${RUN}`,
          titleAliases: [],
          version: null,
          confidence: 0.95,
        })),
      ),
      call: {
        model: 'claude-sonnet-5-5',
        inputTokens: 2_000,
        outputTokens: 200,
        costUsd: 0.006,
        latencyMs: 5,
      },
    };
  },
};

/** A PNG-signed blob of a given size, unique to this run so the image cache starts cold */
const png = (bytes: number) => {
  const b = Buffer.alloc(bytes, 7);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(b);
  Buffer.from(RUN).copy(b, 16);
  return b.toString('base64');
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
  const quotaKey = `quota:youtube:${quotaDay()}`;
  let savedQuota: Record<string, string>;
  const playlist = `周杰倫 - 晴天 ${RUN}\nQueen - Bohemian Rhapsody ${RUN}\nNobody - nothing here ${RUN}`;

  const http = () => request(app.getHttpServer());
  const post = (text: string, key = crypto.randomUUID(), c = cookie) =>
    http()
      .post('/jobs')
      .set('Cookie', c)
      .set('Idempotency-Key', key)
      .send({ sourceType: 'text', text });
  const postPlaylist = (url: string) =>
    http()
      .post('/jobs')
      .set('Cookie', cookie)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ sourceType: 'youtube_playlist', url });

  async function waitForEnd(jobId: string): Promise<JobResponse> {
    for (let i = 0; i < 100; i++) {
      const res = await http().get(`/jobs/${jobId}`).set('Cookie', cookie).expect(200);
      const job = JobResponse.parse(res.body);
      if (['done', 'failed', 'reviewing'].includes(job.status)) return job;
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
      // More than the default 10 jobs a month: this file creates many
      .values(
        subs.map((googleSub, i) => ({ googleSub, email: `jobs${i}@example.com`, jobQuota: QUOTA })),
      )
      .returning();
    userId = created[0]!.id;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule.forRoot(env)] })
      .overrideProvider(TRACK_PARSER)
      .useValue(fakeParser)
      .overrideProvider(YOUTUBE_CLIENT)
      .useValue(fakeYouTube)
      .overrideProvider(SCREENSHOT_PARSER)
      .useValue(fakeScreenshots)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ bufferLogs: true });
    configureApp(app, env);
    await app.listen(0);

    redis = app.get<Redis>(REDIS);
    savedBudget = await redis.get(budgetKey);
    savedQuota = await redis.hgetall(quotaKey);
    const sessions = app.get(SessionService);
    cookie = `${SESSION_COOKIE}=${await sessions.signSession({ userId, role: 'user' })}`;
    otherCookie = `${SESSION_COOKIE}=${await sessions.signSession({ userId: created[1]!.id, role: 'user' })}`;
  });

  afterAll(async () => {
    if (savedBudget === null) await redis?.del(budgetKey);
    else await redis?.set(budgetKey, savedBudget);
    // The fake searches were charged to the real daily YouTube counter; put it back
    await redis?.del(quotaKey);
    if (savedQuota && Object.keys(savedQuota).length) await redis.hset(quotaKey, savedQuota);
    // Drop this run's mapping-table rows (aliases and mappings cascade) and their hot cache
    await handle?.db
      .delete(canonicalTracks)
      .where(sql`${canonicalTracks.title} like ${'%' + RUN + '%'}`);
    for (const k of (await redis?.keys(`map:youtube:*${RUN}*`)) ?? []) await redis.del(k);
    // The screenshot test's exact-cache entry
    const shot = createHash('sha256')
      .update(Buffer.from(png(700_000), 'base64'))
      .digest('hex');
    await redis?.del(
      `icache:${IMAGE_PROMPT_VERSION}:${createHash('sha256').update(shot).digest('hex')}`,
    );
    // The quota test leaves a job parked until tomorrow in the e2e queue
    const queue = new Queue(CONVERSION_QUEUE, { connection: redis, prefix: 'e2e' });
    await queue.obliterate({ force: true });
    await queue.close();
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
    const res = await post(playlist, key).expect(202);
    jobId = CreateJobResponse.parse(res.body).jobId;

    const job = await waitForEnd(jobId);
    expect(job.status).toBe('done');
    expect(job.tracks.map((t) => [t.artist, t.title, t.status])).toEqual([
      ['周杰倫', `晴天 ${RUN}`, 'matched'],
      ['Queen', `Bohemian Rhapsody ${RUN}`, 'matched'],
      ['Nobody', `nothing here ${RUN}`, 'failed'],
    ]);
    expect(job.tracks[0]!.youtube).toMatchObject({ decidedBy: 'rule', source: 'search' });
    expect(job.tracks[0]!.youtube!.score).toBeGreaterThanOrEqual(0.75);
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

  it('runs the same playlist again with zero YouTube searches (mapping table)', async () => {
    const before = searches;
    const res = await post(playlist).expect(202);
    const job = await waitForEnd(res.body.jobId);
    expect(job.status).toBe('done');
    expect(job.tracks.slice(0, 2).map((t) => t.youtube?.source)).toEqual(['mapping', 'mapping']);
    expect(searches).toBe(before);
  });

  it('reports jobs, cache hits, quota, budget and latency on /metrics', async () => {
    const res = await http().get('/metrics').expect(200);
    expect(res.headers['content-type']).toMatch(/^text\/plain/);
    const value = (line: string) =>
      Number(
        res.text
          .split('\n')
          .find((l) => l.startsWith(line))
          ?.split(' ')
          .at(-1) ?? NaN,
      );
    // The two jobs above finished; the second answered both found songs from the mapping table
    expect(value('trackport_jobs_finished_total{status="done"}')).toBeGreaterThanOrEqual(2);
    expect(
      value('trackport_cache_lookups_total{layer="mapping",result="hit"}'),
    ).toBeGreaterThanOrEqual(2);
    expect(res.text).toMatch(/^trackport_youtube_quota_used\{kind="units"\} \d+/m);
    expect(res.text).toMatch(/^trackport_claude_budget_usd 1$/m);
    expect(res.text).toMatch(/^trackport_queue_jobs\{queue="conversion",state="waiting"\} \d+/m);
    expect(res.text).toMatch(
      /^trackport_http_request_seconds_count\{method="POST",route="\/jobs",status="202"\} [1-9]/m,
    );
    expect(res.text).toMatch(/^trackport_process_resident_memory_bytes \d+/m);
  });

  it('leaves an unclear match for review and settles the job as reviewing', async () => {
    const res = await post(`Someone - vague song ${RUN}`).expect(202);
    const job = await waitForEnd(res.body.jobId);
    expect(job.status).toBe('reviewing');
    expect(job.tracks[0]).toMatchObject({ status: 'needs_review' });
    // The best guess stays visible but is not marked as decided
    expect(job.tracks[0]!.youtube).toMatchObject({ videoId: 'unrelated01', decidedBy: null });
  });

  it('parks the job until the YouTube quota resets instead of failing it', async () => {
    await redis.hset(quotaKey, { searches: env.YOUTUBE_SEARCHES_PER_DAY, units: 0 });
    const res = await post(`Fresh - new song ${RUN}`).expect(202);
    const jobId = res.body.jobId as string;

    let text = '';
    for (let i = 0; i < 50 && !text.includes('event: waiting'); i++) {
      await new Promise((r) => setTimeout(r, 100));
      const entries = await redis.xrange(`job:${jobId}:events`, '-', '+');
      text = entries.map(([, f]) => `event: ${JSON.parse(f[1]!).type}`).join('\n');
    }
    expect(text).toContain('event: waiting');
    const job = JobResponse.parse((await http().get(`/jobs/${jobId}`).set('Cookie', cookie)).body);
    expect(job.status).toBe('matching');
    expect(job.tracks[0]!.status).toBe('pending');

    const queue = new Queue(CONVERSION_QUEUE, { connection: redis, prefix: 'e2e' });
    expect(await queue.getJobState(jobId)).toBe('delayed');
    await queue.close();
    await redis.del(quotaKey);
  });

  it('returns the same job for a replayed Idempotency-Key without charging again', async () => {
    const res = await post(playlist, key).expect(202);
    expect(res.headers['idempotent-replayed']).toBe('true');
    expect(res.body.jobId).toBe(jobId);
    expect(await used()).toBe(4); // the three jobs above, not this replay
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

  it("reads a YouTube playlist and keeps the playlist's own videos without searching", async () => {
    const before = searches;
    const res = await postPlaylist(
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLe2egood0001&index=2',
    ).expect(202);
    const job = await waitForEnd(res.body.jobId);
    expect(job).toMatchObject({ status: 'done', sourceType: 'youtube_playlist' });
    expect(
      job.tracks.map((t) => [t.artist, t.title, t.youtube?.videoId, t.youtube?.source]),
    ).toEqual([
      ['Alpha', `first song ${RUN}`, 'plsrc000001', 'playlist'],
      ['Beta', `second song ${RUN}`, 'plsrc000002', 'playlist'],
    ]);
    expect(searches).toBe(before);
  });

  it('fails a missing or empty playlist as bad input, keeping the quota slot', async () => {
    const before = await used();
    const missing = await waitForEnd(
      (await postPlaylist('youtube.com/playlist?list=PLe2emissing01').expect(202)).body.jobId,
    );
    expect(missing).toMatchObject({ status: 'failed' });
    expect(missing.error).toMatch(/找不到這個播放清單/);
    const empty = await waitForEnd((await postPlaylist('PLe2eempty0001').expect(202)).body.jobId);
    expect(empty.error).toMatch(/沒有可以播放的影片/);
    expect(await used()).toBe(before + 2);
  });

  it('rejects playlists the API cannot read before charging anything', async () => {
    const before = await used();
    const mix = await postPlaylist(
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RDdQw4w9WgXcQ',
    ).expect(400);
    expect(mix.body.message).toMatch(/自動產生的合輯/);
    await postPlaylist('https://www.youtube.com/watch?v=dQw4w9WgXcQ').expect(400);
    expect(await used()).toBe(before);
  });

  const postShots = (images: { mediaType: string; data: string }[]) =>
    http()
      .post('/jobs')
      .set('Cookie', cookie)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ sourceType: 'screenshot', images });

  it('reads screenshots, then keeps only their hashes', async () => {
    const before = screenshotCalls;
    // ~1 MB of JSON: past Nest's default 100 KB, within the /jobs limit
    const res = await postShots([{ mediaType: 'image/png', data: png(700_000) }]).expect(202);
    const job = await waitForEnd(res.body.jobId);
    expect(job).toMatchObject({ status: 'done', sourceType: 'screenshot' });
    expect(job.tracks.map((t) => t.title)).toEqual([`shot song 1 ${RUN}`, `shot song 1 ${RUN}`]);
    expect(screenshotCalls).toBe(before + 1);

    const row = await handle.db.query.conversionJobs.findFirst({
      where: eq(conversionJobs.id, job.id),
    });
    const { images } = row!.sourcePayload as { images: Record<string, unknown>[] };
    expect(images[0]).toEqual({
      mediaType: 'image/png',
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it('answers the same screenshots from the exact image cache, at no cost', async () => {
    const before = screenshotCalls;
    const res = await postShots([{ mediaType: 'image/png', data: png(700_000) }]).expect(202);
    const job = await waitForEnd(res.body.jobId);
    expect(job.status).toBe('done');
    expect(screenshotCalls).toBe(before);
    const calls = await handle.db.select().from(llmCalls).where(eq(llmCalls.jobId, job.id));
    expect(calls).toMatchObject([
      { purpose: 'parse_image', cacheLayer: 'exact_image', costUsd: '0.000000' },
    ]);
  });

  it('rejects a file that is not the image it claims to be, before charging', async () => {
    const before = await used();
    const jpegNamedPng = Buffer.from('ffd8ffe000104a464946', 'hex').toString('base64');
    const res = await postShots([{ mediaType: 'image/png', data: jpegNamedPng }]).expect(400);
    expect(res.body.code).toBe('invalid_screenshot');
    await postShots([]).expect(400);
    expect(await used()).toBe(before);
  });

  it('keeps the 100 KB body limit on every other route', async () => {
    await http()
      .post('/auth/logout')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ padding: 'x'.repeat(200_000) }))
      .expect(413);
  });

  /** Like waitForEnd, but runs this job's BullMQ retries at once instead of after the backoff */
  async function waitWithRetries(jobId: string): Promise<JobResponse> {
    const queue = new Queue(CONVERSION_QUEUE, { connection: redis, prefix: 'e2e' });
    try {
      for (let i = 0; i < 150; i++) {
        const bull = await queue.getJob(jobId);
        if (bull && (await bull.isDelayed())) await bull.promote();
        const job = JobResponse.parse(
          (await http().get(`/jobs/${jobId}`).set('Cookie', cookie).expect(200)).body,
        );
        if (['done', 'failed', 'reviewing'].includes(job.status)) return job;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`job ${jobId} did not finish`);
    } finally {
      await queue.close();
    }
  }

  it('retries a Claude outage 3 times, then fails the job and refunds the quota', async () => {
    const before = await used();
    const text = `FLAKY - overloaded ${RUN}`;
    const res = await post(text).expect(202);
    const job = await waitWithRetries(res.body.jobId);
    expect(job).toMatchObject({ status: 'failed', error: '處理時發生錯誤，已重試多次仍失敗' });
    expect(parseCalls.get(text)).toBe(3);
    expect(await used()).toBe(before);
  });

  it('finishes normally when the retry succeeds, and keeps the charge', async () => {
    const before = await used();
    const text = `FLAKY-ONCE - comes back ${RUN}`;
    const res = await post(text).expect(202);
    const job = await waitWithRetries(res.body.jobId);
    expect(job.status).toBe('done');
    expect(parseCalls.get(text)).toBe(2);
    expect(await used()).toBe(before + 1);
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
      .values({ userId, period, jobsUsed: QUOTA })
      .onConflictDoUpdate({
        target: [usageCounters.userId, usageCounters.period],
        set: { jobsUsed: QUOTA },
      });
    const res = await post('a - b').expect(429);
    expect(res.body).toMatchObject({ code: 'quota_exhausted', resetsAt });
    expect(await used()).toBe(QUOTA);
  });
});
