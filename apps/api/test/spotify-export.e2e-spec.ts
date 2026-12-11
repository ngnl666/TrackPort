import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { budgetDay, JobEvent, JobResponse, MeResponse } from '@trackport/contracts';
import {
  and,
  canonicalTracks,
  conversionJobs,
  createDb,
  eq,
  jobTracks,
  llmCalls,
  oauthAccounts,
  platformMappings,
  runMigrations,
  sql,
  users,
  type DbHandle,
} from '@trackport/db';
import {
  ARBITER,
  CONVERSION_QUEUE,
  EXPORT_QUEUE,
  QuotaExhausted,
  SPOTIFY_CLIENTS,
  type Arbiter,
  type SpotifyClient,
  type SpotifyClientFactory,
  type SpotifyTrack,
} from '@trackport/worker';
import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { SESSION_COOKIE, SessionService } from '../src/auth/session.service.js';
import { SPOTIFY_AUTH_FETCH } from '../src/auth/spotify-oauth.service.js';
import { configureApp } from '../src/bootstrap.js';
import { loadEnv } from '../src/config/env.js';
import { REDIS } from '../src/infra/tokens.js';

const subs = [`e2e-${crypto.randomUUID()}`, `e2e-${crypto.randomUUID()}`];
const RUN = `e2e${crypto.randomUUID().slice(0, 8)}`;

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
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  SPOTIFY_CLIENT_ID: 'e2e-spotify-client',
  // Spotify rejects localhost, so the callback lives on 127.0.0.1, where the browser has no cookies
  SPOTIFY_REDIRECT_URI: 'http://127.0.0.1:4000/auth/spotify/callback',
  // Only the first user is on the allowlist
  SPOTIFY_ALLOWED_SUBS: subs[0],
});

/** Spotify's accounts service and /me; records the PKCE fields it was sent */
const exchanges: URLSearchParams[] = [];
const fakeAuthFetch = (async (input: string | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.endsWith('/api/token')) {
    exchanges.push(new URLSearchParams(String(init?.body)));
    return Response.json({
      access_token: 'sp-access-token',
      refresh_token: 'sp-refresh-token',
      expires_in: 3600,
      scope: 'playlist-modify-private playlist-modify-public playlist-read-private',
    });
  }
  if (url.endsWith('/v1/me')) return Response.json({ id: 'spotify-user-1' });
  return new Response('not found', { status: 404 });
}) as typeof fetch;

/**
 * A Spotify account and catalog in memory. The flags make the next call misbehave the way the
 * real API can: a create whose response is lost, a 503 right after a track was added, a 429
 */
const spotify = {
  playlists: new Map<string, { owner: string; description: string; items: string[] }>(),
  /** Every catalog lookup, as "isrc:<code>" or "search:<title>" */
  lookups: [] as string[],
  loseCreateResponse: 0,
  failAfterAdd: 0,
  rateLimitOnce: 0,
};
const catalog: Record<string, SpotifyTrack> = {
  sunny: {
    id: 'sp-sunny',
    uri: 'spotify:track:sp-sunny',
    name: `晴天 ${RUN}`,
    artists: ['周杰倫'],
    durationMs: 269_000,
    isrc: 'TWA530211003',
  },
  queen: {
    id: 'sp-queen',
    uri: 'spotify:track:sp-queen',
    name: `Bohemian Rhapsody ${RUN}`,
    artists: ['Queen'],
    durationMs: 354_000,
    isrc: null,
  },
  // Spotify titles it without the English subtitle the YouTube video had
  crane: {
    id: 'sp-crane',
    uri: 'spotify:track:sp-crane',
    name: `客客氣氣 ${RUN}`,
    artists: ['鶴 The Crane'],
    durationMs: 240_000,
    isrc: null,
  },
  // The parser wrote the artist romanized; Spotify has the Japanese name
  bungei: {
    id: 'sp-bungei',
    uri: 'spotify:track:sp-bungei',
    name: `宿命論とチューリップ ${RUN}`,
    artists: ['文藝天国'],
    durationMs: 250_000,
    isrc: null,
  },
  other: {
    id: 'sp-other',
    uri: 'spotify:track:sp-other',
    name: 'Completely different',
    artists: ['Someone Else'],
    durationMs: 200_000,
    isrc: null,
  },
};
let nextPlaylist = 0;
const fakeSpotify: SpotifyClientFactory = (userId): SpotifyClient => ({
  async byIsrc(isrc) {
    spotify.lookups.push(`isrc:${isrc}`);
    return isrc === 'TWA530211003' ? [catalog.sunny!] : [];
  },
  async search(_artist, title, mode = 'fields') {
    spotify.lookups.push(`search:${title}`);
    if (title.includes('Bohemian')) return [catalog.queen!];
    // Field filters miss these two; only the plain "artist title" query finds them
    if (mode === 'plain' && title.includes('客客氣氣')) return [catalog.crane!];
    if (mode === 'plain' && title.includes('宿命論')) return [catalog.bungei!];
    return [catalog.other!];
  },
  async findByMarker(marker) {
    for (const [id, p] of spotify.playlists) {
      if (p.owner === userId && p.description.includes(marker)) return id;
    }
    return null;
  },
  async create(_title, description) {
    if (spotify.rateLimitOnce) {
      spotify.rateLimitOnce--;
      throw new QuotaExhausted('spotify', undefined, Date.now() + 200);
    }
    const id = `sp-playlist-${++nextPlaylist}`;
    spotify.playlists.set(id, { owner: userId, description, items: [] });
    if (spotify.loseCreateResponse) {
      spotify.loseCreateResponse--;
      throw new Error('socket hang up');
    }
    return id;
  },
  async items(playlistId) {
    return (spotify.playlists.get(playlistId)?.items ?? []).map((uri) => ({
      itemId: uri,
      id: uri,
    }));
  },
  async remove(playlistId, entry) {
    // Like Spotify: every copy of the track goes
    const p = spotify.playlists.get(playlistId)!;
    p.items = p.items.filter((uri) => uri !== entry.id);
  },
  async move(playlistId, _entry, from, to) {
    const items = spotify.playlists.get(playlistId)!.items;
    items.splice(to, 0, ...items.splice(from, 1));
  },
  async add(playlistId, uri, position) {
    const items = spotify.playlists.get(playlistId)!.items;
    items.splice(position ?? items.length, 0, uri);
    if (spotify.failAfterAdd) {
      spotify.failAfterAdd--;
      throw new Error('Spotify 503');
    }
    return 'added';
  },
});

/**
 * Claude stand-in for Spotify arbitration: picks the candidate carrying the requested main
 * title (before any subtitle), whoever the artist is written as, and declines anything else
 */
const judged: string[] = [];
const fakeArbiter: Arbiter = {
  async choose(track, candidates) {
    judged.push(track.title);
    const main = track.title.split(' ')[0]!;
    const index = candidates.findIndex((c) => c.title.includes(main));
    return {
      index: index === -1 ? null : index,
      confidence: 0.9,
      call: {
        model: 'claude-haiku-5-5',
        inputTokens: 300,
        outputTokens: 20,
        costUsd: 0,
        latencyMs: 1,
      },
    };
  },
};

describe('Spotify connect and export (e2e)', () => {
  let app: NestExpressApplication;
  let handle: DbHandle;
  let redis: Redis;
  let exportQueue: Queue;
  const ids: string[] = [];
  const cookies: string[] = [];
  // Arbitration adds to the site-wide Claude budget of the day; put it back afterwards
  const budgetKey = `budget:claude:${budgetDay()}`;
  let savedBudget: string | null = null;
  let canonicalIds: Record<string, string> | undefined;

  const http = () => request(app.getHttpServer());
  const me = async (cookie: string) =>
    MeResponse.parse((await http().get('/me').set('Cookie', cookie).expect(200)).body);
  const getJob = async (jobId: string) =>
    JobResponse.parse(
      (await http().get(`/jobs/${jobId}`).set('Cookie', cookies[0]!).expect(200)).body,
    );
  const startExport = (jobId: string, cookie = cookies[0]!) =>
    http()
      .post(`/jobs/${jobId}/export`)
      .set('Cookie', cookie)
      .send({ target: 'spotify', title: `TrackPort ${RUN}`, privacy: 'private' });

  async function settle(jobId: string): Promise<JobResponse> {
    for (let i = 0; i < 150; i++) {
      for (const delayed of await exportQueue.getDelayed()) await delayed.promote();
      const job = await getJob(jobId);
      if (job.status === 'done') return job;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`job ${jobId} did not settle`);
  }

  async function events(jobId: string): Promise<JobEvent[]> {
    const entries = await redis.xrange(`job:${jobId}:events`, '-', '+');
    return entries.map(([, f]) => JobEvent.parse(JSON.parse(f[1]!)));
  }

  /** Steps 1 and 2 of connecting: returns where Spotify's callback sent the browser */
  async function authorizeAndCallback(cookie: string, query: Record<string, string> = {}) {
    const start = await http().get('/auth/spotify?returnTo=/jobs/abc').set('Cookie', cookie);
    expect(start.status).toBe(302);
    const authorize = new URL(start.headers.location!);
    const state = authorize.searchParams.get('state')!;
    // The callback runs on 127.0.0.1 in real life: no cookie on purpose
    const callback = await http()
      .get('/auth/spotify/callback')
      .query({ code: 'auth-code', state, ...query });
    expect(callback.status).toBe(302);
    return { authorize, callback: new URL(callback.headers.location!) };
  }

  /** A finished job with matched tracks, as the conversion pipeline would leave it */
  async function matchedJob(): Promise<string> {
    const [job] = await handle.db
      .insert(conversionJobs)
      .values({
        userId: ids[0]!,
        sourceType: 'text',
        sourcePayload: { text: RUN },
        targetPlatform: 'youtube',
        status: 'done',
        idempotencyKey: crypto.randomUUID(),
      })
      .returning();
    // The same canonical songs for every job, as matching would resolve them
    canonicalIds ??= Object.fromEntries(
      (
        await handle.db
          .insert(canonicalTracks)
          .values([
            { artist: '周杰倫', title: `晴天 ${RUN}`, isrc: 'TWA530211003', durationMs: 269_000 },
            { artist: 'Queen', title: `Bohemian Rhapsody ${RUN}`, durationMs: 354_000 },
          ])
          .returning()
      ).map((c) => [c.title, c.id]),
    );
    const canonical = async (title: string) => canonicalIds![title]!;
    const track = async (position: number, artist: string, title: string, mapped = true) => ({
      jobId: job!.id,
      position,
      rawText: `${artist} - ${title}`,
      artist,
      title,
      status: 'matched' as const,
      canonicalTrackId: mapped ? await canonical(title) : null,
    });
    await handle.db.insert(jobTracks).values([
      await track(0, '周杰倫', `晴天 ${RUN}`),
      await track(1, 'Queen', `Bohemian Rhapsody ${RUN}`),
      // Not on Spotify: the search finds only an unrelated song
      await track(2, 'Nobody', `Nowhere ${RUN}`, false),
      // The same song twice: added once
      await track(3, '周杰倫', `晴天 ${RUN}`),
    ]);
    return job!.id;
  }

  beforeAll(async () => {
    await runMigrations(env.DATABASE_URL);
    handle = createDb(env.DATABASE_URL, { max: 1 });
    const created = await handle.db
      .insert(users)
      .values(subs.map((googleSub, i) => ({ googleSub, email: `spotify${i}@example.com` })))
      .returning();
    ids.push(...created.map((u) => u.id));

    const moduleRef = await Test.createTestingModule({ imports: [AppModule.forRoot(env)] })
      .overrideProvider(SPOTIFY_AUTH_FETCH)
      .useValue(fakeAuthFetch)
      .overrideProvider(SPOTIFY_CLIENTS)
      .useValue(fakeSpotify)
      .overrideProvider(ARBITER)
      .useValue(fakeArbiter)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ bufferLogs: true });
    configureApp(app, env);
    await app.listen(0);

    redis = app.get<Redis>(REDIS);
    savedBudget = await redis.get(budgetKey);
    exportQueue = new Queue(EXPORT_QUEUE, { connection: redis, prefix: 'e2e' });
    const sessions = app.get(SessionService);
    for (const userId of ids) {
      cookies.push(`${SESSION_COOKIE}=${await sessions.signSession({ userId, role: 'user' })}`);
    }
  });

  afterAll(async () => {
    if (savedBudget === null) await redis?.del(budgetKey);
    else await redis?.set(budgetKey, savedBudget);
    await handle?.db
      .delete(canonicalTracks)
      .where(sql`${canonicalTracks.title} like ${'%' + RUN + '%'}`);
    for (const name of [CONVERSION_QUEUE, EXPORT_QUEUE]) {
      const queue = new Queue(name, { connection: redis, prefix: 'e2e' });
      await queue.obliterate({ force: true });
      await queue.close();
    }
    await exportQueue?.close();
    await app?.close();
    // llm_calls survive a user delete (SET NULL) by design; remove the fake arbitration calls
    // so they do not show up in the dev database's cost numbers
    for (const id of ids) await handle?.db.delete(llmCalls).where(eq(llmCalls.userId, id));
    for (const googleSub of subs)
      await handle?.db.delete(users).where(eq(users.googleSub, googleSub));
    await handle?.close();
  });

  it('offers Spotify only to accounts on the allowlist', async () => {
    expect((await me(cookies[0]!)).spotify).toEqual({ available: true, connected: false });
    expect((await me(cookies[1]!)).spotify).toEqual({ available: false, connected: false });
    const refused = await http().get('/auth/spotify').set('Cookie', cookies[1]!).expect(302);
    expect(refused.headers.location).toBe('http://localhost:3000/?spotify=not_allowed');
  });

  it('never hands the tokens to a browser holding another session', async () => {
    const { callback } = await authorizeAndCallback(cookies[0]!);
    expect(`${callback.origin}${callback.pathname}`).toBe(
      'http://localhost:4000/auth/spotify/finish',
    );
    // Someone else finishing user 0's flow (e.g. a link sent to them) gets nothing
    const stolen = await http()
      .get(`/auth/spotify/finish?nonce=${callback.searchParams.get('nonce')}`)
      .set('Cookie', cookies[1]!)
      .expect(302);
    expect(stolen.headers.location).toBe('http://localhost:3000/jobs/abc?spotify=wrong_account');
    expect((await me(cookies[0]!)).spotify.connected).toBe(false);
    expect((await me(cookies[1]!)).spotify.connected).toBe(false);
  });

  it('connects with PKCE and stores the tokens encrypted', async () => {
    const { authorize, callback } = await authorizeAndCallback(cookies[0]!);
    expect(authorize.origin).toBe('https://accounts.spotify.com');
    expect(authorize.searchParams.get('redirect_uri')).toBe(env.SPOTIFY_REDIRECT_URI);
    expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
    // The code exchange proved the verifier and sent no client secret
    const exchange = exchanges.at(-1)!;
    expect(exchange.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(exchange.has('client_secret')).toBe(false);

    const done = await http()
      .get(`/auth/spotify/finish?nonce=${callback.searchParams.get('nonce')}`)
      .set('Cookie', cookies[0]!)
      .expect(302);
    expect(done.headers.location).toBe('http://localhost:3000/jobs/abc?spotify=connected');
    expect((await me(cookies[0]!)).spotify.connected).toBe(true);

    const row = await handle.db.query.oauthAccounts.findFirst({
      where: and(eq(oauthAccounts.userId, ids[0]!), eq(oauthAccounts.provider, 'spotify')),
    });
    expect(row).toMatchObject({ providerAccountId: 'spotify-user-1' });
    expect(JSON.stringify(row)).not.toContain('sp-access-token');
  });

  it('reports a cancelled authorization and an unknown state', async () => {
    const { callback } = await authorizeAndCallback(cookies[0]!, { error: 'access_denied' });
    expect(callback.toString()).toBe('http://localhost:3000/jobs/abc?spotify=denied');
    const unknown = await http().get('/auth/spotify/callback?code=x&state=nope').expect(302);
    expect(unknown.headers.location).toBe('http://localhost:3000/?spotify=failed');
  });

  let firstJob: string;

  it('exports by ISRC first, then by search, leaving out what Spotify does not have', async () => {
    firstJob = await matchedJob();
    await startExport(firstJob, cookies[1]).expect(404); // not their job
    await startExport(firstJob).expect(202);
    const job = await settle(firstJob);

    expect(job.exports.youtube).toBeNull();
    expect(job.exports.spotify).toMatchObject({ error: null });
    expect(job.exports.spotify!.playlistUrl).toMatch(/^https:\/\/open\.spotify\.com\/playlist\//);
    const mine = [...spotify.playlists.values()].filter((p) => p.owner === ids[0]);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.items).toEqual(['spotify:track:sp-sunny', 'spotify:track:sp-queen']);

    const last = (await events(firstJob)).filter((e) => e.type === 'export').at(-1);
    expect(last).toMatchObject({ target: 'spotify', state: 'done', added: 2, unavailable: 1 });
    // Both answers go to the shared mapping for the next export
    const mapped = await handle.db
      .select({ externalId: platformMappings.externalId })
      .from(platformMappings)
      .innerJoin(canonicalTracks, eq(canonicalTracks.id, platformMappings.canonicalTrackId))
      .where(
        and(
          eq(platformMappings.platform, 'spotify'),
          sql`${canonicalTracks.title} like ${'%' + RUN + '%'}`,
        ),
      );
    expect(mapped.map((m) => m.externalId).sort()).toEqual(['sp-queen', 'sp-sunny']);
  });

  it('syncs the playlist again: a second copy goes, songs added by hand stay, order follows', async () => {
    const playlist = [...spotify.playlists.values()].find((p) => p.description.includes(firstJob))!;
    // In Spotify, by hand: a song of the user's own, and a second copy of one of ours
    playlist.items.push('spotify:track:mine', 'spotify:track:sp-sunny');
    // In TrackPort: Queen moved to the top
    for (const [position, order] of [
      [1, 0],
      [0, 1],
      [2, 2],
      [3, 3],
    ] as const) {
      await handle.db
        .update(jobTracks)
        .set({ playlistOrder: order })
        .where(and(eq(jobTracks.jobId, firstJob), eq(jobTracks.position, position)));
    }
    await startExport(firstJob).expect(202);
    expect((await settle(firstJob)).exports.spotify).toMatchObject({ error: null });
    // Spotify removes every copy of a track, so the one to keep is put back in its place
    expect(playlist.items).toEqual([
      'spotify:track:sp-queen',
      'spotify:track:sp-sunny',
      'spotify:track:mine',
    ]);
  });

  it('survives a lost create response and a failed add without duplicates, from the mapping', async () => {
    const job = await matchedJob();
    const before = spotify.lookups.length;
    spotify.loseCreateResponse = 1;
    spotify.failAfterAdd = 1;
    await startExport(job).expect(202);
    expect((await settle(job)).exports.spotify).toMatchObject({ error: null });

    const lists = [...spotify.playlists.values()].filter((p) => p.description.includes(job));
    expect(lists).toHaveLength(1);
    expect(lists[0]!.items).toEqual(['spotify:track:sp-sunny', 'spotify:track:sp-queen']);
    // Songs already in the mapping are never looked up again; only the one Spotify lacks is
    // searched (once per attempt, three attempts here)
    expect(new Set(spotify.lookups.slice(before))).toEqual(new Set([`search:Nowhere ${RUN}`]));
  });

  it('widens the search, lets Claude settle cross-script names, and lists what is missing', async () => {
    const [job] = await handle.db
      .insert(conversionJobs)
      .values({
        userId: ids[0]!,
        sourceType: 'text',
        sourcePayload: { text: RUN },
        targetPlatform: 'youtube',
        status: 'done',
        idempotencyKey: crypto.randomUUID(),
      })
      .returning();
    const songs = [
      { artist: '鶴 The Crane', title: `客客氣氣 COURTESY ${RUN}` },
      { artist: 'bungeitengoku', title: `宿命論とチューリップ ${RUN}` },
      { artist: 'Nobody', title: `Nowhere ${RUN}` },
    ];
    const canon = await handle.db
      .insert(canonicalTracks)
      .values(songs.map((s) => ({ artist: s.artist, title: s.title })))
      .returning();
    await handle.db.insert(jobTracks).values(
      songs.map((s, position) => ({
        jobId: job!.id,
        position,
        rawText: `${s.artist} - ${s.title}`,
        ...s,
        status: 'matched' as const,
        canonicalTrackId: canon[position]!.id,
      })),
    );

    await startExport(job!.id).expect(202);
    const done = await settle(job!.id);
    expect(done.exports.spotify).toMatchObject({ error: null, missing: [2] });
    const list = [...spotify.playlists.values()].find((p) => p.description.includes(job!.id))!;
    expect(list.items).toEqual(['spotify:track:sp-crane', 'spotify:track:sp-bungei']);
    const last = (await events(job!.id)).filter((e) => e.type === 'export').at(-1);
    expect(last).toMatchObject({ state: 'done', added: 2, unavailable: 1, missing: [2] });

    // Claude decided the romanized artist; the rule never asked it about the other two
    expect(judged).toContain(`宿命論とチューリップ ${RUN}`);
    const bungei = await handle.db.query.platformMappings.findFirst({
      where: and(
        eq(platformMappings.canonicalTrackId, canon[1]!.id),
        eq(platformMappings.platform, 'spotify'),
      ),
    });
    expect(bungei).toMatchObject({ externalId: 'sp-bungei', source: 'llm' });
  });

  it('parks the export on a Spotify 429 and finishes it afterwards', async () => {
    const job = await matchedJob();
    spotify.rateLimitOnce = 1;
    await startExport(job).expect(202);
    expect((await settle(job)).exports.spotify).toMatchObject({ error: null });
    const waiting = (await events(job)).find((e) => e.type === 'waiting');
    expect(waiting).toMatchObject({ reason: 'spotify_rate_limit' });
  });
});
