/**
 * Claude token cost with and without the semantic cache (week 5 acceptance), measured on the
 * real pipeline:
 *
 *   pnpm --filter @trackport/worker build
 *   EXTERNAL_API_MODE=fill pnpm --filter @trackport/worker scache:cost [--max-searches=12]
 *
 * Pass 1 runs the eval set as written, with the cache on: like a first user, it fills the
 * mapping table and the cache. Pass 2 is a second user pasting the same songs spelled another
 * way (the labels' other spellings: "Jay Chou - 晴天", Simplified Chinese...), only for the songs
 * that reached Claude in pass 1, since the cache can only save money on those. Pass 2 runs
 * twice from the same snapshot of the mapping table: cache off, then cache on. The difference
 * in Claude arbitration tokens is what the cache saves.
 *
 * Uses its own cache keys and index (scache-eval:, idx:scache-eval) and removes them at the
 * end. Live YouTube searches (not served from fixtures) are capped by --max-searches; a song
 * past the cap is skipped and reported. Plain Node type stripping runs this file.
 */
import Anthropic from '@anthropic-ai/sdk';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import {
  ClaudeArbiter,
  ClaudeTrackParser,
  createRecordingFetch,
  LocalEmbedder,
  MatchingEngine,
  MusicBrainzApi,
  normalizeText,
  RedisJudgeCache,
  YouTubeApi,
  type ExternalApiMode,
  type LlmCallRecord,
  type MappedVideo,
  type ParsedTrack,
} from '../dist/index.js';

interface Case {
  input: string;
  artist: string[];
  title: string[];
  youtubeIds: string[];
}

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const mode = (process.env.EXTERNAL_API_MODE ?? 'fill') as ExternalApiMode;
if (mode !== 'fill' && mode !== 'replay') {
  console.error('Run with EXTERNAL_API_MODE=fill (or replay): live searches must be counted');
  process.exit(1);
}
const maxSearches = Number(
  process.argv.find((a) => a.startsWith('--max-searches='))?.slice('--max-searches='.length) ?? 12,
);

class SearchCapReached extends Error {}
let liveSearches = 0;
const fetchFn = createRecordingFetch(mode, join(here, '..', 'fixtures', 'http'), (url) => {
  if (!url.includes('/youtube/v3/search')) return;
  if (liveSearches >= maxSearches) throw new SearchCapReached(url);
  liveSearches++;
});

const asList = (v: unknown) => (Array.isArray(v) ? v.map(String) : v ? [String(v)] : []);
const cases: Case[] = readFileSync(join(root, 'eval', 'dataset.jsonl'), 'utf8')
  .split('\n')
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l) as Record<string, unknown>)
  .map((r) => ({
    input: String(r.input),
    artist: asList(r.artist),
    title: asList(r.title),
    youtubeIds: asList(r.youtubeId),
  }));

/** In-memory mapping table that can be copied, so both pass-2 runs start from the same state */
class MemoryMappings {
  aliases = new Map<string, string>();
  videos = new Map<string, MappedVideo>();
  byMbid = new Map<string, string>();
  seq = 0;
  clone() {
    const c = new MemoryMappings();
    c.aliases = new Map(this.aliases);
    c.videos = new Map(this.videos);
    c.byMbid = new Map(this.byMbid);
    c.seq = this.seq;
    return c;
  }
  async findByAlias(key: string) {
    const id = this.aliases.get(key);
    return id ? { canonicalTrackId: id, video: this.videos.get(id) ?? null } : null;
  }
  async findByCanonical(id: string) {
    return this.videos.get(id) ?? null;
  }
  async upsertCanonical(input: { mbid: string | null }) {
    if (input.mbid && this.byMbid.has(input.mbid)) return this.byMbid.get(input.mbid)!;
    const id = `c${++this.seq}`;
    if (input.mbid) this.byMbid.set(input.mbid, id);
    return id;
  }
  async linkAlias(key: string, id: string) {
    this.aliases.set(key, id);
  }
  async save(m: MappedVideo, keys: string[]) {
    this.videos.set(m.canonicalTrackId, m);
    for (const k of keys) this.aliases.set(k, m.canonicalTrackId);
  }
  async findUserChoice() {
    return null;
  }
  async vote() {
    return 0;
  }
}

let lastMb = 0;
const limiter = {
  async acquire(_name: string, intervalMs: number) {
    const wait = lastMb + intervalMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastMb = Date.now();
  },
};

const claude = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY ?? 'replay',
  fetch: fetchFn,
});
const parser = new ClaudeTrackParser(claude);
const youtube = new YouTubeApi(process.env.YOUTUBE_API_KEY ?? 'replay', fetchFn);
const contact = process.env.MUSICBRAINZ_CONTACT;
const musicbrainz = contact
  ? new MusicBrainzApi(`TrackPort/0.5 ( ${contact} )`, limiter as never, fetchFn)
  : null;
const arbiter = new ClaudeArbiter(claude);
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
const embedder = new LocalEmbedder();
const CACHE = { prefix: 'scache-eval:', index: 'idx:scache-eval', random: () => 1 };

function engineFor(mappings: MemoryMappings, withCache: boolean) {
  return new MatchingEngine({
    mappings,
    youtube,
    musicbrainz,
    arbiter,
    quota: { charge: async () => true, markExhausted: async () => {} },
    searchCache: null,
    judgeCache: withCache ? new RedisJudgeCache(redis, embedder, CACHE) : null,
    warn: (message, extra) => console.warn(`! ${message}`, extra),
  });
}

/** Parses the lines in one call and pairs each case with the track that came from its line */
async function parse(lines: string[]) {
  const { tracks, call } = await parser.parseText(lines.join('\n'));
  const used = new Set<number>();
  const picked = lines.map((line, i) => {
    const j = tracks.findIndex(
      (t, k) =>
        !used.has(k) && normalizeText(t.raw) && normalizeText(line).includes(normalizeText(t.raw)),
    );
    const k = j >= 0 ? j : !used.has(i) && i < tracks.length ? i : -1;
    if (k < 0) return null;
    used.add(k);
    return tracks[k] ?? null;
  });
  return { picked, call };
}

interface SongRun {
  calls: LlmCallRecord[];
  status: string;
  correct: boolean | null;
  skipped?: string;
}

async function matchAll(engine: MatchingEngine, items: { track: ParsedTrack | null; c: Case }[]) {
  const out: SongRun[] = [];
  for (const { track, c } of items) {
    const calls: LlmCallRecord[] = [];
    if (!track) {
      out.push({ calls, status: 'unparsed', correct: null });
      continue;
    }
    try {
      const r = await engine.match(
        {
          artist: track.artist,
          artistAliases: track.artistAliases,
          title: track.title,
          titleAliases: track.titleAliases,
          version: track.version,
        },
        { mayUseClaude: async () => true, recordClaudeCall: async (x) => void calls.push(x) },
      );
      const picked = r.selected !== null ? r.candidates[r.selected]?.videoId : undefined;
      out.push({
        calls,
        status: r.status,
        correct: c.youtubeIds.length
          ? r.status === 'matched' && c.youtubeIds.includes(picked!)
          : null,
      });
    } catch (err) {
      const capped =
        err instanceof SearchCapReached || (err as Error).cause instanceof SearchCapReached;
      if (!capped) throw err;
      out.push({ calls, status: 'skipped', correct: null, skipped: 'search cap' });
    }
  }
  return out;
}

const tokens = (calls: LlmCallRecord[]) =>
  calls.reduce((s, x) => s + x.inputTokens + x.outputTokens, 0);
const usd = (calls: LlmCallRecord[]) => calls.reduce((s, x) => s + x.costUsd, 0);

try {
  // Pass 1: the eval set as written, cache on, filling the mapping table and the cache
  const mappings = new MemoryMappings();
  const p1 = await parse(cases.map((c) => c.input));
  const run1 = await matchAll(
    engineFor(mappings, true),
    cases.map((c, i) => ({ c, track: p1.picked[i]! })),
  );
  const judged = cases
    .map((c, i) => ({ c, i, run: run1[i]! }))
    .filter((x) => x.run.calls.some((k) => !k.cacheLayer));
  console.log(
    `pass 1: ${cases.length} songs, ${judged.length} reached Claude arbitration; ${liveSearches} live searches so far`,
  );

  // Pass 2: the same songs spelled another way, only those that reached Claude
  const variants = judged
    .map(({ c }) => {
      const artist = c.artist[1] ?? c.artist[0]!;
      const title = c.title[1] ?? c.title[0]!;
      return artist === c.artist[0] && title === c.title[0]
        ? null
        : { c, line: `${artist} - ${title}` };
    })
    .filter((v): v is { c: Case; line: string } => v !== null);
  const p2 = await parse(variants.map((v) => v.line));
  const items = variants.map((v, i) => ({ c: v.c, track: p2.picked[i]! }));
  const off = await matchAll(engineFor(mappings.clone(), false), items);
  const on = await matchAll(engineFor(mappings.clone(), true), items);

  const judgeCalls = (runs: SongRun[]) => runs.flatMap((r) => r.calls.filter((k) => !k.cacheLayer));
  const hits = (runs: SongRun[]) =>
    runs.flatMap((r) => r.calls.filter((k) => k.cacheLayer === 'semantic'));
  const offJudge = judgeCalls(off);
  const onJudge = judgeCalls(on);
  const wrongHits = on.filter(
    (r, i) =>
      r.calls.some((k) => k.cacheLayer === 'semantic') &&
      r.correct === false &&
      off[i]!.correct !== false,
  ).length;

  const p1Judge = run1.flatMap((r) => r.calls.filter((k) => !k.cacheLayer));
  const lines = [
    `pass 1 (as written): ${p1Judge.length} Claude arbitration calls, ${tokens(p1Judge)} tokens, $${usd(p1Judge).toFixed(5)}`,
    `pass 2: ${variants.length} songs written another way (${judged.length - variants.length} had no other spelling)`,
    ...variants.map(
      (v, i) =>
        `  ${v.line}: off ${off[i]!.status}${off[i]!.skipped ? ` (${off[i]!.skipped})` : ''}, on ${on[i]!.status}${on[i]!.calls.some((k) => k.cacheLayer) ? ' (cache hit)' : ''}`,
    ),
    '',
    `cache off: ${offJudge.length} Claude arbitration calls, ${tokens(offJudge)} tokens, $${usd(offJudge).toFixed(5)}`,
    `cache on:  ${onJudge.length} Claude arbitration calls, ${tokens(onJudge)} tokens, $${usd(onJudge).toFixed(5)}; ${hits(on).length} cache hits`,
    `hits that changed a correct answer into a wrong one: ${wrongHits}`,
    `parsing (same either way): pass 1 ${tokens([p1.call])} tokens $${usd([p1.call]).toFixed(5)}, pass 2 ${tokens([p2.call])} tokens $${usd([p2.call]).toFixed(5)}`,
    `live YouTube searches: ${liveSearches} (cap ${maxSearches})`,
  ];
  console.log(lines.join('\n'));
  const out = join(
    root,
    'eval',
    'results',
    `scache-cost-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
  );
  writeFileSync(
    out,
    `${JSON.stringify(
      {
        at: new Date().toISOString(),
        mode,
        judgedInPass1: judged.length,
        pass1: {
          parse: { tokens: tokens([p1.call]), usd: usd([p1.call]) },
          judge: { calls: p1Judge.length, tokens: tokens(p1Judge), usd: usd(p1Judge) },
        },
        variants: variants.map((v, i) => ({ line: v.line, off: off[i], on: on[i] })),
        off: { calls: offJudge.length, tokens: tokens(offJudge), usd: usd(offJudge) },
        on: {
          calls: onJudge.length,
          tokens: tokens(onJudge),
          usd: usd(onJudge),
          hits: hits(on).length,
        },
        wrongHits,
        liveSearches,
      },
      null,
      2,
    )}\n`,
  );
  console.log(`Saved ${out}`);
} finally {
  // This run's cache entries and index only; production's idx:scache is untouched
  await redis.call('FT.DROPINDEX', CACHE.index, 'DD').catch(() => undefined);
  await redis.quit();
}
