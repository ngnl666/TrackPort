import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  CopySharedResponse,
  CreateJobResponse,
  ExportResponse,
  JobEvent,
  JobResponse,
  JobTracksResponse,
  MeResponse,
  ReviewTrackResponse,
  SharedPlaylist,
  ShareResponse,
  UsageResponse,
} from '@trackport/contracts';
import {
  and,
  canonicalTracks,
  createDb,
  eq,
  llmCalls,
  oauthAccounts,
  platformMappings,
  runMigrations,
  sql,
  users,
  type DbHandle,
} from '@trackport/db';
import {
  CONVERSION_QUEUE,
  EXPORT_QUEUE,
  failures,
  GOOGLE_TOKENS,
  PlaylistGone,
  quotaDay,
  TokenCipher,
  TRACK_PARSER,
  YOUTUBE_CLIENT,
  YOUTUBE_PLAYLISTS,
  YOUTUBE_SCOPE,
  GoogleTokenStore,
  type PlaylistClientFactory,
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
  // Only so the token store exists; nothing here talks to Google
  GOOGLE_CLIENT_ID: 'e2e-client',
  GOOGLE_CLIENT_SECRET: 'e2e-secret',
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64'),
});

const RUN = `e2e${crypto.randomUUID().slice(0, 8)}`;

/** One track per line, "artist - title" */
const fakeParser: TrackParser = {
  async parseText(text) {
    return {
      tracks: text.split('\n').map((raw) => {
        const [artist, title] = raw.split(' - ');
        return {
          raw,
          artist: artist ?? null,
          artistAliases: [],
          title: title ?? raw,
          titleAliases: [],
          version: null,
          confidence: 0.9,
        };
      }),
      call: { model: 'fake', inputTokens: 1, outputTokens: 1, costUsd: 0, latencyMs: 1 },
    };
  },
};

/** "vague" finds only an unrelated video (left for review); anything else its official MV */
let searches = 0;
const fakeYouTube: YouTubeClient = {
  async search(query) {
    searches++;
    if (query.includes('vague'))
      return [{ videoId: 'unrelated01', title: 'Top 10 cats', channel: 'Pets' }];
    const videoId = createHash('sha1').update(query).digest('base64url').slice(0, 11);
    return [{ videoId, title: `${query} (Official MV)`, channel: 'Label' }];
  },
  async durations() {
    return new Map();
  },
  async video(videoId) {
    if (videoId === 'missing0000') return null;
    return { videoId, title: `Picked ${videoId}`, channel: 'Someone', durationMs: 200_000 };
  },
  async playlistPage() {
    return { items: [], nextPageToken: null };
  },
};

/**
 * The user's YouTube account in memory. Failure switches simulate the cases a retry must
 * survive: the create response lost after YouTube made the playlist, an insert that went
 * through but answered 503, and a revoked grant.
 */
const youtubeAccount = {
  playlists: new Map<string, { owner: string; description: string; videos: string[] }>(),
  loseCreateResponse: 0,
  failAfterAdd: 0,
  revoked: false,
  /** Every write, in order: what a sync actually did */
  calls: [] as string[],
};
const fakePlaylists: PlaylistClientFactory = (userId) => ({
  async findByMarker(marker) {
    for (const [id, p] of youtubeAccount.playlists) {
      if (p.owner === userId && p.description.includes(marker)) return id;
    }
    return null;
  },
  async create(_title, description) {
    if (youtubeAccount.revoked) throw failures.youtubeReauthorize();
    const id = `PL${RUN}${youtubeAccount.playlists.size}`;
    youtubeAccount.playlists.set(id, { owner: userId, description, videos: [] });
    if (youtubeAccount.loseCreateResponse-- > 0) throw new Error('socket hang up');
    return id;
  },
  async items(id) {
    const p = youtubeAccount.playlists.get(id);
    if (!p) throw new PlaylistGone(id);
    return p.videos.map((v, i) => ({ itemId: `${id}-${i}`, id: v }));
  },
  async add(id, videoId, position) {
    const videos = youtubeAccount.playlists.get(id)!.videos;
    videos.splice(position ?? videos.length, 0, videoId);
    youtubeAccount.calls.push(`add ${videoId}`);
    if (youtubeAccount.failAfterAdd-- > 0) throw new Error('YouTube 503 backendError');
    return 'added';
  },
  async remove(id, entry, at) {
    youtubeAccount.playlists.get(id)!.videos.splice(at, 1);
    youtubeAccount.calls.push(`remove ${entry.id}`);
  },
  async move(id, entry, from, to) {
    const videos = youtubeAccount.playlists.get(id)!.videos;
    videos.splice(to, 0, ...videos.splice(from, 1));
    youtubeAccount.calls.push(`move ${entry.id}`);
  },
});

describe('Review and YouTube export (e2e)', () => {
  let app: NestExpressApplication;
  let handle: DbHandle;
  let redis: Redis;
  let exportQueue: Queue;
  const subs = [`e2e-${crypto.randomUUID()}`, `e2e-${crypto.randomUUID()}`];
  const ids: string[] = [];
  const cookies: string[] = [];
  const quotaKey = `quota:youtube:${quotaDay()}`;
  let savedQuota: Record<string, string>;

  const http = () => request(app.getHttpServer());
  const post = (text: string, cookie = cookies[0]!) =>
    http()
      .post('/jobs')
      .set('Cookie', cookie)
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ sourceType: 'text', text });
  const getJob = async (jobId: string, cookie = cookies[0]!) =>
    JobResponse.parse((await http().get(`/jobs/${jobId}`).set('Cookie', cookie).expect(200)).body);
  const getTracks = async (jobId: string, cookie = cookies[0]!) =>
    JobTracksResponse.parse(
      (await http().get(`/jobs/${jobId}/tracks`).set('Cookie', cookie).expect(200)).body,
    ).tracks;
  const patch = (jobId: string, trackId: string, body: object, cookie = cookies[0]!) =>
    http().patch(`/jobs/${jobId}/tracks/${trackId}`).set('Cookie', cookie).send(body);
  const startExport = (jobId: string, cookie = cookies[0]!) =>
    http()
      .post(`/jobs/${jobId}/export`)
      .set('Cookie', cookie)
      .send({ target: 'youtube', title: `TrackPort ${RUN}` });

  /** Polls until the pipeline settles; promotes BullMQ retries so backoff does not slow tests */
  async function settle(jobId: string, cookie = cookies[0]!): Promise<JobResponse> {
    for (let i = 0; i < 150; i++) {
      for (const delayed of await exportQueue.getDelayed()) await delayed.promote();
      const job = await getJob(jobId, cookie);
      if (['done', 'failed', 'reviewing'].includes(job.status)) return job;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`job ${jobId} did not settle`);
  }

  async function events(jobId: string): Promise<JobEvent[]> {
    const entries = await redis.xrange(`job:${jobId}:events`, '-', '+');
    return entries.map(([, f]) => JobEvent.parse(JSON.parse(f[1]!)));
  }

  beforeAll(async () => {
    await runMigrations(env.DATABASE_URL);
    handle = createDb(env.DATABASE_URL, { max: 1 });
    const created = await handle.db
      .insert(users)
      .values(subs.map((googleSub, i) => ({ googleSub, email: `review${i}@example.com` })))
      .returning();
    ids.push(...created.map((u) => u.id));

    const moduleRef = await Test.createTestingModule({ imports: [AppModule.forRoot(env)] })
      .overrideProvider(TRACK_PARSER)
      .useValue(fakeParser)
      .overrideProvider(YOUTUBE_CLIENT)
      .useValue(fakeYouTube)
      .overrideProvider(YOUTUBE_PLAYLISTS)
      .useValue(fakePlaylists)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ bufferLogs: true });
    configureApp(app, env);
    await app.listen(0);

    redis = app.get<Redis>(REDIS);
    savedQuota = await redis.hgetall(quotaKey);
    exportQueue = new Queue(EXPORT_QUEUE, { connection: redis, prefix: 'e2e' });
    const sessions = app.get(SessionService);
    for (const userId of ids) {
      cookies.push(`${SESSION_COOKIE}=${await sessions.signSession({ userId, role: 'user' })}`);
    }
  });

  afterAll(async () => {
    await redis?.del(quotaKey);
    if (savedQuota && Object.keys(savedQuota).length) await redis.hset(quotaKey, savedQuota);
    await handle?.db
      .delete(canonicalTracks)
      .where(sql`${canonicalTracks.title} like ${'%' + RUN + '%'}`);
    for (const k of (await redis?.keys(`map:youtube:*${RUN}*`)) ?? []) await redis.del(k);
    for (const name of [CONVERSION_QUEUE, EXPORT_QUEUE]) {
      const queue = new Queue(name, { connection: redis, prefix: 'e2e' });
      await queue.obliterate({ force: true });
      await queue.close();
    }
    await exportQueue?.close();
    await app?.close();
    for (const id of ids) await handle?.db.delete(llmCalls).where(eq(llmCalls.userId, id));
    for (const googleSub of subs)
      await handle?.db.delete(users).where(eq(users.googleSub, googleSub));
    await handle?.close();
  });

  const vague = `Someone - vague song ${RUN}`;
  let reviewJobId: string;

  it('lists every track with its candidates for the review screen', async () => {
    const res = await post(vague).expect(202);
    reviewJobId = CreateJobResponse.parse(res.body).jobId;
    expect((await settle(reviewJobId)).status).toBe('reviewing');

    const [track] = await getTracks(reviewJobId);
    expect(track).toMatchObject({ status: 'needs_review' });
    expect(track!.candidates.map((c) => c.videoId)).toEqual(['unrelated01']);
  });

  it('refuses a bad URL, an unknown video, a foreign candidate and other users', async () => {
    const [track] = await getTracks(reviewJobId);
    const bad = await patch(reviewJobId, track!.id, { action: 'video', video: 'hello' });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('invalid_video');
    const gone = await patch(reviewJobId, track!.id, {
      action: 'video',
      video: 'https://youtu.be/missing0000',
    });
    expect(gone.body.code).toBe('video_not_found');
    await patch(reviewJobId, track!.id, {
      action: 'select',
      candidateId: crypto.randomUUID(),
    }).expect(404);
    await patch(reviewJobId, track!.id, { action: 'skip' }, cookies[1]).expect(404);
  });

  it('accepts a pasted video, writes it back and settles the job as done', async () => {
    const [track] = await getTracks(reviewJobId);
    const res = await patch(reviewJobId, track!.id, {
      action: 'video',
      video: 'https://www.youtube.com/watch?v=picked00001&t=30s',
    }).expect(200);
    const body = ReviewTrackResponse.parse(res.body);
    expect(body.jobStatus).toBe('done');
    expect(body.track).toMatchObject({ status: 'matched' });
    expect(body.track.youtube).toMatchObject({ videoId: 'picked00001', decidedBy: 'user' });
    expect(body.track.candidates.map((c) => c.videoId)).toContain('picked00001');
    expect((await getJob(reviewJobId)).status).toBe('done');
  });

  it("uses one user's pick for their own next job, but not for anyone else yet", async () => {
    const before = searches;
    const mine = await settle(CreateJobResponse.parse((await post(vague).expect(202)).body).jobId);
    expect(mine.status).toBe('done');
    expect(mine.tracks[0]!.youtube).toMatchObject({ videoId: 'picked00001', decidedBy: 'user' });
    expect(searches).toBe(before);

    const theirs = await settle(
      CreateJobResponse.parse((await post(vague, cookies[1]).expect(202)).body).jobId,
      cookies[1],
    );
    expect(theirs.status).toBe('reviewing');
    expect(theirs.tracks[0]!.youtube?.videoId).toBe('unrelated01');

    // A second user agreeing moves the shared mapping for everybody
    await patch(
      theirs.id,
      theirs.tracks[0]!.id,
      { action: 'video', video: 'picked00001' },
      cookies[1],
    ).expect(200);
    const [mapping] = await handle.db
      .select()
      .from(platformMappings)
      .innerJoin(canonicalTracks, eq(canonicalTracks.id, platformMappings.canonicalTrackId))
      .where(
        and(
          eq(platformMappings.platform, 'youtube'),
          sql`${canonicalTracks.title} like ${'%' + RUN + '%'}`,
        ),
      );
    expect(mapping?.platform_mappings).toMatchObject({ externalId: 'picked00001', source: 'user' });
  });

  it('can leave any track out with skip', async () => {
    const job = await getJob(reviewJobId);
    const res = await patch(reviewJobId, job.tracks[0]!.id, { action: 'skip' }).expect(200);
    expect(ReviewTrackResponse.parse(res.body).track.status).toBe('skipped');
  });

  let exportJobId: string;

  it('refuses to export before YouTube is connected', async () => {
    const playlist = [`A - one ${RUN}`, `B - two ${RUN}`, `A - one ${RUN}`, `C - three ${RUN}`];
    const res = await post(playlist.join('\n')).expect(202);
    exportJobId = CreateJobResponse.parse(res.body).jobId;
    expect((await settle(exportJobId)).status).toBe('done');
    const refused = await startExport(exportJobId).expect(409);
    expect(refused.body.code).toBe('youtube_not_connected');
  });

  it('stores the YouTube tokens encrypted and reports the connection', async () => {
    const tokens = app.get<GoogleTokenStore>(GOOGLE_TOKENS);
    await tokens.save(ids[0]!, subs[0]!, {
      accessToken: 'plain-access-token',
      refreshToken: 'plain-refresh-token',
      expiresInS: 3600,
      scopes: ['openid', YOUTUBE_SCOPE],
    });
    const row = await handle.db.query.oauthAccounts.findFirst({
      where: eq(oauthAccounts.userId, ids[0]!),
    });
    expect(row!.accessTokenEnc).toMatch(/^v1\./);
    expect(JSON.stringify(row)).not.toContain('plain-');
    await expect(tokens.accessToken(ids[0]!)).resolves.toBe('plain-access-token');

    const me = MeResponse.parse((await http().get('/me').set('Cookie', cookies[0]!)).body);
    expect(me.youtubeConnected).toBe(true);
  });

  it('exports once, surviving a lost create response and a failed insert without duplicates', async () => {
    youtubeAccount.loseCreateResponse = 1;
    youtubeAccount.failAfterAdd = 1;
    const res = await startExport(exportJobId).expect(202);
    expect(ExportResponse.parse(res.body).status).toBe('exporting');

    const job = await settle(exportJobId);
    expect(job).toMatchObject({ status: 'done', exports: { youtube: { error: null } } });
    const mine = [...youtubeAccount.playlists.values()].filter((p) => p.owner === ids[0]);
    expect(mine).toHaveLength(1);
    // Four lines, one repeated: three distinct videos, each exactly once, in playlist order
    const videos = job.tracks.map((t) => t.youtube!.videoId);
    expect(mine[0]!.videos).toEqual([...new Set(videos)]);
    expect(job.exports.youtube!.playlistUrl).toMatch(
      /^https:\/\/www\.youtube\.com\/playlist\?list=PL/,
    );
    expect(job.exports.youtube!.exportedAt).not.toBeNull();
    expect(job.exports.spotify).toBeNull();

    const last = (await events(exportJobId)).filter((e) => e.type === 'export').at(-1);
    expect(last).toMatchObject({ target: 'youtube', state: 'done', added: 3, total: 3 });
  });

  it('syncs into the same playlist: a replaced video swaps places with the new one', async () => {
    const job = await getJob(exportJobId);
    const [before] = [...youtubeAccount.playlists.values()].filter((p) => p.owner === ids[0]);
    const replaced = before!.videos[1];
    await patch(exportJobId, job.tracks[1]!.id, { action: 'video', video: 'picked00002' }).expect(
      200,
    );
    await startExport(exportJobId).expect(202);
    expect((await settle(exportJobId)).status).toBe('done');

    const mine = [...youtubeAccount.playlists.values()].filter((p) => p.owner === ids[0]);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.videos).toHaveLength(3);
    expect(mine[0]!.videos[1]).toBe('picked00002');
    expect(mine[0]!.videos).not.toContain(replaced);
  });

  it('lets only one of two simultaneous export requests through', async () => {
    const [a, b] = await Promise.all([startExport(exportJobId), startExport(exportJobId)]);
    expect([a.status, b.status].sort()).toEqual([202, 409]);
    await settle(exportJobId);
  });

  it('puts the job back to done with a reconnect hint when the grant was revoked', async () => {
    youtubeAccount.revoked = true;
    youtubeAccount.playlists.clear(); // deleted on YouTube: the export has to create a new one
    await startExport(exportJobId).expect(202);
    const job = await settle(exportJobId);
    expect(job.status).toBe('done');
    expect(job.exports.youtube!.error).toMatch(/重新連結/);
    const last = (await events(exportJobId)).filter((e) => e.type === 'export').at(-1);
    expect(last).toMatchObject({ state: 'failed', reauthorize: true });
    youtubeAccount.revoked = false;
  });

  it('asks to connect again when the tokens were encrypted with another key', async () => {
    // As if TOKEN_ENCRYPTION_KEY changed after the user connected
    const otherKey = new GoogleTokenStore(
      handle.db,
      new TokenCipher(Buffer.alloc(32, 7).toString('base64')),
      { clientId: 'id', clientSecret: 'secret' },
    );
    const grant = {
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
      expiresInS: 3600,
      scopes: ['openid', YOUTUBE_SCOPE],
    };
    const tokens = app.get<GoogleTokenStore>(GOOGLE_TOKENS);
    const tokenRow = () =>
      handle.db.query.oauthAccounts.findFirst({ where: eq(oauthAccounts.userId, ids[1]!) });

    await otherKey.save(ids[1]!, subs[1]!, grant);
    await expect(tokens.accessToken(ids[1]!)).rejects.toMatchObject({
      code: 'youtube_reauthorize',
    });
    expect(await tokenRow()).toMatchObject({ accessTokenEnc: null, refreshTokenEnc: null });

    await otherKey.save(ids[1]!, subs[1]!, grant);
    const me = MeResponse.parse((await http().get('/me').set('Cookie', cookies[1]!)).body);
    expect(me.youtubeConnected).toBe(false);
    expect((await tokenRow())!.refreshTokenEnc).toBeNull();
  });

  it('refuses to export while tracks still wait for review', async () => {
    const res = await post(`Other - vague tune ${RUN}`).expect(202);
    const jobId = CreateJobResponse.parse(res.body).jobId;
    expect((await settle(jobId)).status).toBe('reviewing');
    const refused = await startExport(jobId).expect(409);
    expect(refused.body.code).toBe('review_pending');
  });

  it('settles the job when a song waiting for review is unticked, and reopens it when ticked', async () => {
    const res = await post(`Fine - song ${RUN}\nLost - vague one ${RUN}`).expect(202);
    const jobId = CreateJobResponse.parse(res.body).jobId;
    expect((await settle(jobId)).status).toBe('reviewing');
    const lost = (await getJob(jobId)).tracks.find((t) => t.status === 'needs_review')!;
    expect(lost.included).toBe(true);

    const off = ReviewTrackResponse.parse(
      (await patch(jobId, lost.id, { action: 'include', included: false }).expect(200)).body,
    );
    expect(off).toMatchObject({ jobStatus: 'done', track: { included: false } });
    // The match stays: ticking it again brings the review back
    expect(off.track.status).toBe('needs_review');
    const on = ReviewTrackResponse.parse(
      (await patch(jobId, lost.id, { action: 'include', included: true }).expect(200)).body,
    );
    expect(on.jobStatus).toBe('reviewing');
  });

  let orderedJobId: string;

  it('exports only the ticked songs, in the order they were dragged into', async () => {
    const lines = [`D - first ${RUN}`, `E - second ${RUN}`, `F - third ${RUN}`];
    orderedJobId = CreateJobResponse.parse((await post(lines.join('\n')).expect(202)).body).jobId;
    const [first, second, third] = (await settle(orderedJobId)).tracks;

    await http()
      .put(`/jobs/${orderedJobId}/order`)
      .set('Cookie', cookies[0]!)
      .send({ trackIds: [first!.id, second!.id] })
      .expect(422);
    await http()
      .put(`/jobs/${orderedJobId}/order`)
      .set('Cookie', cookies[0]!)
      .send({ trackIds: [third!.id, second!.id, first!.id] })
      .expect(204);
    await patch(orderedJobId, second!.id, { action: 'include', included: false }).expect(200);

    const job = await getJob(orderedJobId);
    expect(job.tracks.map((t) => [t.id, t.order])).toEqual([
      [third!.id, 0],
      [second!.id, 1],
      [first!.id, 2],
    ]);
    await startExport(orderedJobId).expect(202);
    expect((await settle(orderedJobId)).status).toBe('done');
    const playlist = [...youtubeAccount.playlists.values()].find((p) =>
      p.description.includes(orderedJobId),
    );
    expect(playlist!.videos).toEqual([third!.youtube!.videoId, first!.youtube!.videoId]);
  });

  it('syncs an exported playlist: removes, reorders and adds, leaving songs added by hand', async () => {
    const lines = ['G', 'H', 'I', 'J'].map((a) => `${a} - sync ${a} ${RUN}`);
    const jobId = CreateJobResponse.parse((await post(lines.join('\n')).expect(202)).body).jobId;
    const [g, h, i, j] = (await settle(jobId)).tracks;
    const v = (t: JobResponse['tracks'][number] | undefined) => t!.youtube!.videoId;
    await startExport(jobId).expect(202);
    await settle(jobId);
    const playlist = [...youtubeAccount.playlists.values()].find((p) =>
      p.description.includes(jobId),
    )!;
    expect(playlist.videos).toEqual([v(g), v(h), v(i), v(j)]);
    const lastSync = async () =>
      (await events(jobId)).filter((e) => e.type === 'export' && e.state === 'done').at(-1);

    // On YouTube, by hand: a song of the user's own, and a second copy of one of ours
    playlist.videos.splice(1, 0, 'handadded01');
    playlist.videos.push(v(g));
    // In TrackPort: H left out, J moved to the top
    await patch(jobId, h!.id, { action: 'include', included: false }).expect(200);
    await http()
      .put(`/jobs/${jobId}/order`)
      .set('Cookie', cookies[0]!)
      .send({ trackIds: [j!.id, g!.id, h!.id, i!.id] })
      .expect(204);
    youtubeAccount.calls.length = 0;
    await startExport(jobId).expect(202);
    expect((await settle(jobId)).status).toBe('done');
    expect(playlist.videos).toEqual([v(j), v(g), 'handadded01', v(i)]);
    // G and I already stood in the right order: only J moved (each write costs 50 units)
    expect(youtubeAccount.calls).toEqual([`remove ${v(g)}`, `remove ${v(h)}`, `move ${v(j)}`]);
    expect(await lastSync()).toMatchObject({ inserted: 0, removed: 1, moved: 1 });

    // Ticked again: inserted right where it belongs, nothing else touched
    await patch(jobId, h!.id, { action: 'include', included: true }).expect(200);
    youtubeAccount.calls.length = 0;
    await startExport(jobId).expect(202);
    await settle(jobId);
    expect(playlist.videos).toEqual([v(j), v(g), v(h), 'handadded01', v(i)]);
    expect(youtubeAccount.calls).toEqual([`add ${v(h)}`]);
    expect(await lastSync()).toMatchObject({ inserted: 1, removed: 0, moved: 0 });
  });

  it('shares a read-only page of the ticked songs, and turns it off', async () => {
    const share = () => http().post(`/jobs/${orderedJobId}/share`).set('Cookie', cookies[0]!);
    const { slug } = ShareResponse.parse((await share().expect(201)).body);
    expect(ShareResponse.parse((await share().expect(201)).body).slug).toBe(slug);
    await http().post(`/jobs/${orderedJobId}/share`).set('Cookie', cookies[1]!).expect(404);

    // No cookie: the page is public, and shows nothing about the owner
    const page = await http().get(`/share/${slug}`).expect(200);
    const playlist = SharedPlaylist.parse(page.body);
    expect(playlist.tracks.map((t) => t.title)).toEqual([`third ${RUN}`, `first ${RUN}`]);
    expect(JSON.stringify(page.body)).not.toMatch(/review0@example\.com|userId/);

    // A viewer copies it into a job of their own: the same songs and videos, ready to export,
    // without a monthly slot; asking again returns the same copy
    await http().post(`/share/${slug}/copy`).expect(401);
    const usage = async () =>
      UsageResponse.parse((await http().get('/me/usage').set('Cookie', cookies[1]!)).body).used;
    const usedBefore = await usage();
    const copy = () => http().post(`/share/${slug}/copy`).set('Cookie', cookies[1]!);
    const { jobId } = CopySharedResponse.parse((await copy().expect(201)).body);
    expect(CopySharedResponse.parse((await copy().expect(201)).body).jobId).toBe(jobId);
    expect(await usage()).toBe(usedBefore);
    const copied = await getJob(jobId, cookies[1]!);
    expect(copied.status).toBe('done');
    expect(copied.shareSlug).toBeNull();
    expect(
      copied.tracks.map((t) => [t.title, t.youtube?.videoId, t.status, t.included, t.order]),
    ).toEqual(playlist.tracks.map((t, i) => [t.title, t.youtube?.videoId, 'matched', true, i]));
    await http().get(`/jobs/${jobId}`).set('Cookie', cookies[0]!).expect(404);

    await http().delete(`/jobs/${orderedJobId}/share`).set('Cookie', cookies[0]!).expect(204);
    await http().get(`/share/${slug}`).expect(404);
    await http().get('/share/not-a-slug').expect(404);
    await http().post(`/share/${slug}/copy`).set('Cookie', cookies[1]!).expect(404);
  });

  it('resumes SSE after the cursor of the snapshot, not from the start', async () => {
    const job = await getJob(exportJobId);
    expect(job.eventsCursor).toMatch(/^\d+-\d+$/);
    const before = await events(exportJobId);
    await startExport(exportJobId).expect(202);
    await settle(exportJobId);
    const res = await fetch(
      new URL(`/jobs/${exportJobId}/events?after=${job.eventsCursor}`, await app.getUrl()),
      { headers: { cookie: cookies[0]! } },
    );
    const types = [...(await res.text()).matchAll(/^event: (\w+)$/gm)].map((m) => m[1]);
    expect(types[0]).toBe('status');
    expect(types.at(-1)).toBe('status');
    expect(types.length).toBe((await events(exportJobId)).length - before.length);
  });
});
