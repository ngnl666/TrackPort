// Covers for songs stored before week 8: canonical tracks that MusicBrainz identified but that
// have no release group yet (a mapping-table hit never asks MusicBrainz again). One lookup per
// song at MusicBrainz's 1 request a second, plus up to 3 HEAD checks on the Cover Art Archive.
//
//   pnpm --filter @trackport/worker build
//   pnpm --filter @trackport/worker covers:backfill [--limit=200]
//
// Needs DATABASE_URL, REDIS_URL and MUSICBRAINZ_CONTACT in the root .env. Safe to rerun: done
// songs are skipped, and a song whose releases have no art is left for the next run.
import { and, canonicalTracks, createDb, eq, isNotNull, isNull } from '@trackport/db';
import { Redis } from 'ioredis';
import { MusicBrainzApi, RedisRateLimiter } from '../dist/index.js';

const limit = Number(process.argv.find((a) => a.startsWith('--limit='))?.split('=')[1] ?? 200);
const contact = process.env.MUSICBRAINZ_CONTACT;
if (!contact || !process.env.DATABASE_URL) {
  console.error('MUSICBRAINZ_CONTACT and DATABASE_URL are required (root .env)');
  process.exit(1);
}

const { db, close } = createDb(process.env.DATABASE_URL, { max: 1 });
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
const mb = new MusicBrainzApi(`TrackPort/0.4 ( ${contact} )`, new RedisRateLimiter(redis));

const todo = await db
  .select({ id: canonicalTracks.id, mbid: canonicalTracks.mbid, title: canonicalTracks.title })
  .from(canonicalTracks)
  .where(and(isNotNull(canonicalTracks.mbid), isNull(canonicalTracks.releaseGroupMbid)))
  .limit(limit);

let found = 0;
for (const [i, t] of todo.entries()) {
  try {
    const group = await mb.releaseGroupOf(t.mbid!);
    if (group) {
      await db
        .update(canonicalTracks)
        .set({ releaseGroupMbid: group })
        .where(eq(canonicalTracks.id, t.id));
      found++;
    }
    console.log(`${i + 1}/${todo.length} ${t.title}: ${group ?? 'no cover'}`);
  } catch (err) {
    console.log(`${i + 1}/${todo.length} ${t.title}: ${(err as Error).message}`);
  }
}
console.log(`${found} of ${todo.length} songs got a cover`);
await close();
redis.disconnect();
