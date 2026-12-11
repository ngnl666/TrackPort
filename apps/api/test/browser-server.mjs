// The API for the browser tests (apps/web/e2e): the real AppModule from dist/, with Claude,
// YouTube search and the user's YouTube account replaced by in-memory fakes, so a Playwright
// run costs no quota and gives the same answers every time.
//
//   pnpm --filter @trackport/api build && node apps/api/test/browser-server.mjs
//
// Plain JavaScript on purpose: Node's type stripping cannot run Nest's decorators, so this
// loads the compiled module instead of the TypeScript sources.
//
// Test-only routes (this server only):
//   GET /__e2e/login      sets the session cookie of a fresh admin test user, back to the web app
//   GET /__e2e/playlists  the fake YouTube account's playlists, for assertions
//   GET /__e2e/run        this run's id; tests put it in song titles so cleanup finds them
import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { canonicalTracks, createDb, eq, llmCalls, runMigrations, sql, users } from '@trackport/db';
import {
  CONVERSION_QUEUE,
  EXPORT_QUEUE,
  GOOGLE_TOKENS,
  SCREENSHOT_PARSER,
  TRACK_PARSER,
  YOUTUBE_CLIENT,
  YOUTUBE_PLAYLISTS,
  YOUTUBE_QUOTA,
  YOUTUBE_SCOPE,
} from '@trackport/worker';
import { Queue } from 'bullmq';
import { AppModule } from '../dist/app.module.js';
import { SESSION_COOKIE, SessionService } from '../dist/auth/session.service.js';
import { configureApp } from '../dist/bootstrap.js';
import { loadEnv } from '../dist/config/env.js';
import { REDIS } from '../dist/infra/tokens.js';

const PORT = Number(process.env.E2E_API_PORT ?? 4100);
const WEB = process.env.E2E_WEB_URL ?? 'http://localhost:3100';
/** Test users' google_sub and song titles start with this; a run cleans up every earlier one */
const PREFIX = 'pw';
const RUN = `${PREFIX}${crypto.randomUUID().slice(0, 8)}`;

const env = loadEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'warn',
  DATABASE_URL:
    process.env.DATABASE_URL ?? 'postgres://trackport:trackport@localhost:5432/trackport',
  REDIS_URL: process.env.REDIS_URL ?? 'redis://localhost:6379',
  API_PUBLIC_URL: `http://localhost:${PORT}`,
  WEB_PUBLIC_URL: WEB,
  SESSION_SECRET: 'playwright-session-secret-that-is-long-enough',
  SEMANTIC_CACHE: 'off',
  QUEUE_PREFIX: PREFIX,
  GOOGLE_CLIENT_ID: 'pw-client',
  GOOGLE_CLIENT_SECRET: 'pw-secret',
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 5).toString('base64'),
});

/** One song per line, "artist - title" */
const fakeParser = {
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
      call: {
        model: 'claude-haiku-5-5',
        inputTokens: 1,
        outputTokens: 1,
        costUsd: 0,
        latencyMs: 1,
      },
    };
  },
};

/** Every screenshot shows the same two songs */
const fakeScreenshots = {
  async parseImages(images) {
    return {
      tracks: ['Alpha - pasted one', 'Beta - pasted two'].map((raw) => {
        const [artist, title] = raw.split(' - ');
        return {
          raw: `${raw} ${RUN}`,
          artist,
          artistAliases: [],
          title: `${title} ${RUN}`,
          titleAliases: [],
          version: null,
          confidence: 0.95,
        };
      }),
      call: {
        model: 'claude-sonnet-5-5',
        inputTokens: 1,
        outputTokens: 1,
        costUsd: 0,
        latencyMs: images.length,
      },
    };
  },
};

const videoId = (query) => createHash('sha1').update(query).digest('base64url').slice(0, 11);
/** "vague" finds only an unrelated video, so the song waits for review */
const fakeYouTube = {
  async search(query) {
    if (query.includes('vague'))
      return [{ videoId: 'unrelated01', title: 'Top 10 cats', channel: 'Pets' }];
    return [{ videoId: videoId(query), title: `${query} (Official MV)`, channel: 'Label' }];
  },
  async durations() {
    return new Map();
  },
  async video(id) {
    return { videoId: id, title: `Picked ${id}`, channel: 'Someone', durationMs: 200_000 };
  },
  async playlistPage() {
    return { items: [], nextPageToken: null };
  },
};

/**
 * The real budget counts in Redis under today's date, shared with `pnpm dev`: fake searches
 * must never be charged there, or the dev server would wait for a quota it never used
 */
const unlimitedQuota = {
  async charge() {
    return true;
  },
  async markExhausted() {},
  async usage() {
    return { searches: 0, units: 0 };
  },
};

const playlists = new Map();
const fakePlaylists = (userId) => ({
  async findByMarker(marker) {
    for (const [id, p] of playlists)
      if (p.owner === userId && p.description.includes(marker)) return id;
    return null;
  },
  async create(title, description) {
    const id = `PL${RUN}${playlists.size}`;
    playlists.set(id, { owner: userId, title, description, videos: [] });
    return id;
  },
  async items(id) {
    return (playlists.get(id)?.videos ?? []).map((v, i) => ({ itemId: `${id}-${i}`, id: v }));
  },
  async add(id, video, position) {
    const videos = playlists.get(id).videos;
    videos.splice(position ?? videos.length, 0, video);
    return 'added';
  },
  async remove(id, _entry, at) {
    playlists.get(id).videos.splice(at, 1);
  },
  async move(id, _entry, from, to) {
    const videos = playlists.get(id).videos;
    videos.splice(to, 0, ...videos.splice(from, 1));
  },
});

await runMigrations(env.DATABASE_URL);
const handle = createDb(env.DATABASE_URL, { max: 2 });

/** Everything browser tests ever created: also clears what a killed run left behind */
async function cleanUp(redis) {
  for (const name of [CONVERSION_QUEUE, EXPORT_QUEUE]) {
    const queue = new Queue(name, { connection: redis, prefix: PREFIX });
    await queue.obliterate({ force: true });
    await queue.close();
  }
  const stale = await handle.db.query.users.findMany({
    where: sql`${users.googleSub} like ${`${PREFIX}%`}`,
  });
  for (const user of stale) {
    await handle.db.delete(llmCalls).where(eq(llmCalls.userId, user.id));
    await handle.db.delete(users).where(eq(users.id, user.id));
  }
  // Shared song rows: titles end in " pw" + 8 hex characters
  await handle.db
    .delete(canonicalTracks)
    .where(sql`${canonicalTracks.title} ~ ${` ${PREFIX}[0-9a-f]{8}$`}`);
  // and their hot cache in Redis (normalized keys end in pw + 8 hex characters): left behind,
  // it would point a later run's songs at canonical rows deleted above
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'map:youtube:*', 'COUNT', 1000);
    cursor = next;
    const ours = keys.filter((k) => new RegExp(`${PREFIX}[0-9a-f]{8}$`).test(k));
    if (ours.length) await redis.del(...ours);
  } while (cursor !== '0');
}
const moduleRef = await Test.createTestingModule({ imports: [AppModule.forRoot(env)] })
  .overrideProvider(TRACK_PARSER)
  .useValue(fakeParser)
  .overrideProvider(YOUTUBE_CLIENT)
  .useValue(fakeYouTube)
  .overrideProvider(YOUTUBE_PLAYLISTS)
  .useValue(fakePlaylists)
  .overrideProvider(YOUTUBE_QUOTA)
  .useValue(unlimitedQuota)
  .overrideProvider(SCREENSHOT_PARSER)
  .useValue(fakeScreenshots)
  .compile();
const app = moduleRef.createNestApplication({ bufferLogs: true });
const redis = app.get(REDIS);
await cleanUp(redis);
const createdUsers = [];

app.use('/__e2e/login', async (_req, res) => {
  const [user] = await handle.db
    .insert(users)
    .values({
      googleSub: `${RUN}-${createdUsers.length}`,
      email: `${RUN}@example.com`,
      role: 'admin',
    })
    .returning();
  createdUsers.push(user.id);
  // YouTube is already connected: the browser tests start after Google's consent screen
  await app.get(GOOGLE_TOKENS).save(user.id, user.googleSub, {
    accessToken: 'pw-access',
    refreshToken: 'pw-refresh',
    expiresInS: 3600,
    scopes: ['openid', YOUTUBE_SCOPE],
  });
  const token = await app.get(SessionService).signSession({ userId: user.id, role: 'admin' });
  res.cookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'lax', path: '/' });
  res.redirect(302, `${WEB}/`);
});
app.use('/__e2e/run', (_req, res) => {
  res.json({ run: RUN });
});
app.use('/__e2e/playlists', (_req, res) => {
  res.json([...playlists.entries()].map(([id, p]) => ({ id, ...p })));
});

configureApp(app, env);
// All interfaces: the browser may resolve localhost to ::1
await app.listen(PORT);
console.log(`browser-test API on http://localhost:${PORT} (run ${RUN})`);

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  // Test users cascade to their jobs; the shared song rows carry the prefix in their titles
  await cleanUp(redis);
  await app.close();
  await handle.close();
  process.exit(0);
}
// configureApp enabled Nest's shutdown hooks, which close Redis and exit on SIGTERM before the
// cleanup could finish: this server handles the signals itself and closes the app last
process.removeAllListeners('SIGTERM');
process.removeAllListeners('SIGINT');
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
