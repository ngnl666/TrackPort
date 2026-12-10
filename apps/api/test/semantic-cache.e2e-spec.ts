import { RedisJudgeCache, songText, type Embedder } from '@trackport/worker';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The semantic cache against the real Redis 8 vector index. The embedder is a stand-in with
 * hand-set distances, so each test controls exactly how close two requests are; the real model
 * is measured by `pnpm --filter @trackport/worker scache:curve`.
 */
const DIM = 384;
const RUN = `e2e${crypto.randomUUID().slice(0, 6)}`;

const basis = (i: number) => {
  const v = new Float32Array(DIM);
  v[i] = 1;
  return v;
};
/** A unit vector at cosine distance `distance` from basis(base) */
function near(base: number, other: number, distance: number) {
  const cos = 1 - distance;
  const v = new Float32Array(DIM);
  v[base] = cos;
  v[other] = Math.sqrt(1 - cos * cos);
  return v;
}

const vectors = new Map<string, Float32Array>([
  [songText('周杰倫', '晴天'), basis(0)],
  [songText('周杰伦', '晴天'), near(0, 1, 0.01)],
  // As close as a spelling variant: embeddings do put other songs of the same artist this close
  [songText('周杰倫', '七里香'), near(0, 2, 0.01)],
  [songText('Jay Chou', 'Sunny Day'), near(0, 3, 0.2)],
  [songText('Lock', 'Test'), basis(20)],
]);
const fakeEmbedder: Embedder = {
  model: 'fake',
  dim: DIM,
  async embed(texts) {
    return texts.map((t) => vectors.get(t) ?? basis(100));
  },
};

const video = (suffix: string, title: string) => ({
  videoId: `${RUN}-${suffix}`,
  title,
  channel: '周杰倫 Jay Chou',
  durationMs: 269_000,
  rank: 0,
});
const sunny = video('sunny', '周杰倫 Jay Chou【晴天 Sunny Day】Official MV');
const other = video('other', '周杰倫 Jay Chou【稻香】Official MV');
const jasmine = video('jasmine', '周杰倫 Jay Chou【七里香】Official MV');

const track = (artist: string, title: string, extra: Partial<{ version: string }> = {}) => ({
  artist,
  artistAliases: [],
  title,
  titleAliases: [],
  version: extra.version ?? null,
  durationMs: null,
});

describe('Semantic cache (e2e, Redis vector index)', () => {
  let redis: Redis;
  let cache: RedisJudgeCache;

  beforeAll(async () => {
    redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
    // Never sample these hits into the real audit list
    cache = new RedisJudgeCache(redis, fakeEmbedder, { random: () => 1 });
    await cache.save(track('周杰倫', '晴天'), sunny, 0.9);
  });

  afterAll(async () => {
    // Remove this run's entries (and any lock left behind) from the shared index
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'scache:*', 'COUNT', 500);
      cursor = next;
      for (const key of keys) {
        const id = key.startsWith('scache:judge:') ? await redis.hget(key, 'candidate_id') : null;
        if (id?.startsWith(RUN)) await redis.del(key);
      }
    } while (cursor !== '0');
    await redis.quit();
  });

  it('reuses a verdict for the same song written another way, at its new position', async () => {
    const hit = await cache.find(track('周杰伦', '晴天'), [other, sunny]);
    expect(hit).toMatchObject({ index: 1, confidence: 0.9 });
    expect(hit!.distance).toBeCloseTo(0.01, 3);
  });

  it('never applies a verdict to a video that is not among the candidates', async () => {
    expect(await cache.find(track('周杰伦', '晴天'), [other])).toBeNull();
    await cache.release(track('周杰伦', '晴天'), [other]);
  });

  it('keeps versions apart: a live request does not reuse the original verdict', async () => {
    const live = track('周杰伦', '晴天', { version: 'live' });
    expect(await cache.find(live, [sunny])).toBeNull();
    await cache.release(live, [sunny]);
  });

  it("rejects another song's verdict even when its embedding is just as close", async () => {
    // 七里香 is within the threshold of 晴天, but the cached video does not name 七里香
    const q = track('周杰倫', '七里香');
    expect(await cache.find(q, [jasmine, sunny])).toBeNull();
    await cache.release(q, [jasmine, sunny]);
  });

  it('misses beyond the distance threshold', async () => {
    const q = track('Jay Chou', 'Sunny Day');
    expect(await cache.find(q, [sunny])).toBeNull();
    await cache.release(q, [sunny]);
  });

  it('lets one of two identical concurrent requests ask Claude; the other gets its answer', async () => {
    const q = track('Lock', 'Test');
    const v = video('lock', 'Lock - Test (Official Video)');
    const first = await cache.find(q, [v]); // miss: takes the lock
    expect(first).toBeNull();
    const second = cache.find(q, [v]); // waits for the lock holder
    await new Promise((r) => setTimeout(r, 300));
    await cache.save(q, v, 0.8);
    await cache.release(q, [v]);
    expect(await second).toMatchObject({ index: 0, confidence: 0.8, distance: 0 });
  });
});
