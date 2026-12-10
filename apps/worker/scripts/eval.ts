/**
 * Runs the real pipeline over the labelled eval set and reports accuracy.
 *
 *   pnpm --filter @trackport/worker build
 *   pnpm --filter @trackport/worker eval                # parse + full matching
 *   pnpm --filter @trackport/worker eval --parse-only   # Claude parsing only, no YouTube quota
 *   pnpm --filter @trackport/worker eval --validate     # check the dataset, no API calls
 *   pnpm --filter @trackport/worker eval --twice        # then the same songs again: cache effect
 *
 * EVAL_MAX_LIVE_SEARCHES caps YouTube searches that really go to the network in fill or
 * record mode (fixtures replay for free); a song past the cap is skipped and reported, so
 * `EXTERNAL_API_MODE=fill EVAL_MAX_LIVE_SEARCHES=0` shows what a full run would still cost.
 *
 * EXTERNAL_API_MODE=record saves every Claude/YouTube/MusicBrainz response under
 * apps/worker/fixtures/http; EXTERNAL_API_MODE=replay reruns the same eval offline for free,
 * which is how scoring and threshold changes get compared without spending quota.
 *
 * Reports, on cases with a labelled youtubeId:
 *   - baseline: week 2's "first search result" accuracy, from the same search
 *   - engine:   the matching engine's final pick (rule, Claude arbitration, review)
 *   - a threshold table (coverage vs. precision of auto-accepting the top score), the data
 *     behind THRESHOLDS in src/matching/score.ts
 * Plain Node type stripping runs this file, so it uses erasable TypeScript only.
 */
import Anthropic from '@anthropic-ai/sdk';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ClaudeArbiter,
  ClaudeTrackParser,
  createRecordingFetch,
  MatchingEngine,
  MusicBrainzApi,
  aliasKey,
  normalizeText,
  PARSE_MODEL,
  THRESHOLDS,
  YouTubeApi,
  type ExternalApiMode,
  type LlmCallRecord,
  type MappedVideo,
  type MatchResult,
  type ParsedTrack,
  type VideoResult,
} from '../dist/index.js';

interface Case {
  input: string;
  /** Accepted spellings; the first is the canonical one */
  artist: string[];
  title: string[];
  /** Acceptable YouTube videos (official MV, official audio...), when labelled */
  youtubeIds?: string[];
}

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
// EVAL_DATASET points at another file, e.g. a small dataset to try the pipeline on
const datasetPath = process.env.EVAL_DATASET ?? join(root, 'eval', 'dataset.jsonl');
const parseOnly = process.argv.includes('--parse-only');
const mode = (process.env.EXTERNAL_API_MODE ?? 'live') as ExternalApiMode;
const twice = process.argv.includes('--twice');
const maxLiveSearches = Number(process.env.EVAL_MAX_LIVE_SEARCHES ?? Infinity);
class SearchCapReached extends Error {}
let liveSearches = 0;
let cappedSearches = 0;
const fetchFn = createRecordingFetch(mode, join(here, '..', 'fixtures', 'http'), (url) => {
  if (!url.includes('/youtube/v3/search')) return;
  if (liveSearches >= maxLiveSearches) {
    cappedSearches++;
    throw new SearchCapReached(url);
  }
  liveSearches++;
});
const capped = (err: unknown) =>
  err instanceof SearchCapReached || (err as Error | undefined)?.cause instanceof SearchCapReached;

if (!existsSync(datasetPath)) {
  console.error(
    `Missing ${datasetPath}. Copy eval/dataset.example.jsonl and label it (eval/README.md).`,
  );
  process.exit(1);
}
// --validate: check the labelled dataset only, with no API calls and no quota spent
if (process.argv.includes('--validate')) {
  const problems: string[] = [];
  const seenInput = new Map<string, number>();
  const seenVideo = new Map<string, number>();
  let labelled = 0;
  readFileSync(datasetPath, 'utf8')
    .split('\n')
    .forEach((line, i) => {
      if (line.trim() === '') return;
      const at = `line ${i + 1}`;
      let raw: Record<string, unknown>;
      try {
        raw = JSON.parse(line) as Record<string, unknown>;
      } catch {
        problems.push(`${at}: not valid JSON`);
        return;
      }
      const list = (v: unknown) =>
        Array.isArray(v)
          ? v.every((x) => typeof x === 'string' && x.trim() !== '') && v.length > 0
          : typeof v === 'string' && v.trim() !== '';
      if (typeof raw.input !== 'string' || raw.input.trim() === '')
        problems.push(`${at}: "input" is missing`);
      if (!list(raw.artist)) problems.push(`${at}: "artist" must be a name or a list of names`);
      if (!list(raw.title)) problems.push(`${at}: "title" must be a title or a list of titles`);
      // One id, or a list when several videos are equally right (official MV and official audio)
      const ids = (
        raw.youtubeId === undefined || raw.youtubeId === null || raw.youtubeId === ''
          ? []
          : Array.isArray(raw.youtubeId)
            ? raw.youtubeId
            : [raw.youtubeId]
      ).map(String);
      if (ids.some((id) => !/^[A-Za-z0-9_-]{11}$/.test(id))) {
        problems.push(`${at}: "youtubeId" should be the 11 characters after watch?v= (or a list)`);
      }
      if (ids.length) labelled++;
      const input = String(raw.input ?? '');
      if (seenInput.has(input)) problems.push(`${at}: same input as line ${seenInput.get(input)}`);
      seenInput.set(input, i + 1);
      for (const id of ids) {
        if (seenVideo.has(id)) problems.push(`${at}: same youtubeId as line ${seenVideo.get(id)}`);
        seenVideo.set(id, i + 1);
      }
    });
  const total = seenInput.size;
  console.log(`${total} cases, ${labelled} with a youtubeId`);
  if (total > 50) problems.push(`${total} cases: the parser handles at most 50 per run`);
  for (const p of problems) console.log(`✗ ${p}`);
  if (problems.length === 0) console.log('Dataset looks good.');
  process.exit(problems.length ? 1 : 0);
}

// Replay needs no real keys: requests are answered from fixtures
const apiKey = process.env.ANTHROPIC_API_KEY ?? (mode === 'replay' ? 'replay' : undefined);
const youtubeKey = process.env.YOUTUBE_API_KEY ?? (mode === 'replay' ? 'replay' : undefined);
if (!apiKey || (!parseOnly && !youtubeKey)) {
  console.error(
    'Set ANTHROPIC_API_KEY' + (parseOnly ? '' : ' and YOUTUBE_API_KEY') + ' in the root .env',
  );
  process.exit(1);
}

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : [String(v)]);
const cases: Case[] = readFileSync(datasetPath, 'utf8')
  .split('\n')
  .filter((l) => l.trim() !== '')
  .map((l) => {
    const raw = JSON.parse(l) as Record<string, unknown>;
    return {
      input: String(raw.input),
      artist: asList(raw.artist),
      title: asList(raw.title),
      // null or missing: not labelled yet (pnpm eval:label fills these in)
      youtubeIds:
        raw.youtubeId === undefined || raw.youtubeId === null || raw.youtubeId === ''
          ? undefined
          : asList(raw.youtubeId),
    };
  });

const matchesAny = (got: string | null, accepted: string[]) =>
  accepted.some((a) => normalizeText(a) === normalizeText(got));
/** A credited duet ("Lady Gaga, Bruno Mars") is right when any of the names is */
const artistMatches = (got: string | null, accepted: string[]) =>
  matchesAny(got, accepted) ||
  (got ?? '')
    .split(/\s*(?:,|&|、|×|\/|\bx\b|\bfeat\.?|\bft\.?|\band\b)\s*/i)
    .some((part) => part.trim() !== '' && matchesAny(part, accepted));

const claude = new Anthropic({ apiKey, fetch: fetchFn });
const claudeCalls: LlmCallRecord[] = [];
const { tracks, call } = await new ClaudeTrackParser(claude).parseText(
  cases.map((c) => c.input).join('\n'),
);
claudeCalls.push(call);

// The parser keeps input order; match each case to the parsed track that came from its line
const used = new Set<number>();
const pick = (c: Case, i: number): ParsedTrack | null => {
  const byRaw = tracks.findIndex(
    (t, j) =>
      !used.has(j) &&
      normalizeText(t.raw) !== '' &&
      normalizeText(c.input).includes(normalizeText(t.raw)),
  );
  const j = byRaw >= 0 ? byRaw : !used.has(i) && i < tracks.length ? i : -1;
  if (j < 0) return null;
  used.add(j);
  return tracks[j] ?? null;
};

/** A fresh in-memory mapping table: every case is matched from scratch, nothing is cached */
class MemoryMappings {
  aliases = new Map<string, string>();
  videos = new Map<string, MappedVideo>();
  byMbid = new Map<string, string>();
  seq = 0;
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
  /** The eval runs without a user, so manual picks never apply */
  async findUserChoice() {
    return null;
  }
  async vote() {
    return 0;
  }
}

/** One MusicBrainz request per 1.1 s, in process (the app uses the Redis limiter instead) */
let lastMb = 0;
const limiter = {
  async acquire(_name: string, intervalMs: number) {
    const wait = lastMb + intervalMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastMb = Date.now();
  },
};
const contact = process.env.MUSICBRAINZ_CONTACT;

const searchCache = new Map<string, VideoResult[]>();
const mappings = new MemoryMappings();

/** YouTube budget and Claude arbitration spent by the current pass */
const spend = { searches: 0, units: 0 };
const judgeCalls = () => claudeCalls.filter((c) => c !== call).length;

const engine = parseOnly
  ? null
  : new MatchingEngine({
      mappings,
      youtube: new YouTubeApi(youtubeKey!, fetchFn),
      musicbrainz: contact
        ? new MusicBrainzApi(`TrackPort/0.3 ( ${contact} )`, limiter as never, fetchFn)
        : null,
      arbiter: new ClaudeArbiter(claude),
      // Counts what each pass would spend from the daily YouTube budget
      quota: {
        charge: async (cost: { searches?: number; units: number }) => {
          spend.searches += cost.searches ?? 0;
          spend.units += cost.units;
          return true;
        },
        markExhausted: async () => {},
      },
      // In memory, like the 7-day Redis search cache in production
      searchCache: {
        get: async (q: string) => searchCache.get(q) ?? null,
        set: async (q: string, results: VideoResult[]) => void searchCache.set(q, results),
      },
      warn: (message, extra) => console.warn(`! ${message}`, extra),
    });

const picks = cases.map((c, i) => pick(c, i));
const matchCase = async (t: ParsedTrack | null): Promise<MatchResult | 'capped' | null> => {
  if (!engine || !t) return null;
  try {
    return await engine.match(
      {
        artist: t.artist,
        artistAliases: t.artistAliases,
        title: t.title,
        titleAliases: t.titleAliases,
        version: t.version,
      },
      { mayUseClaude: async () => true, recordClaudeCall: async (x) => void claudeCalls.push(x) },
    );
  } catch (err) {
    if (capped(err)) return 'capped';
    throw err;
  }
};

const rows = [];
let skippedByCap = 0;
for (const [i, c] of cases.entries()) {
  const t = picks[i]!;
  const parsedOk = !!t && artistMatches(t.artist, c.artist) && matchesAny(t.title, c.title);
  const outcome = await matchCase(t);
  if (outcome === 'capped') skippedByCap++;
  const result = outcome === 'capped' ? null : outcome;
  const top = result?.candidates[0] ?? null;
  // Week 2's baseline: the first result of the first search (not of the "official" retry)
  const firstResult = result?.candidates.find((x) => x.rank === 0 && !x.retry) ?? null;
  const picked = result && result.selected !== null ? result.candidates[result.selected]! : null;
  const label = c.youtubeIds ?? null;
  const isRight = (videoId: string | undefined) => !!videoId && !!label?.includes(videoId);
  rows.push({
    input: c.input,
    expected: { artist: c.artist[0], title: c.title[0], youtubeIds: label },
    parsed: t
      ? { artist: t.artist, title: t.title, version: t.version, confidence: t.confidence }
      : null,
    parsedOk,
    status: result?.status ?? null,
    decidedBy: result?.decidedBy ?? null,
    picked: picked
      ? {
          videoId: picked.videoId,
          title: picked.title,
          channel: picked.channel,
          score: picked.score,
        }
      : null,
    topScore: top?.score ?? null,
    topCorrect: label && top ? isRight(top.videoId) : null,
    baselineCorrect: label && result ? isRight(firstResult?.videoId) : null,
    // Counted as correct only when the engine committed to the right video (not left for review)
    engineCorrect: label && result ? result.status === 'matched' && isRight(picked?.videoId) : null,
    candidates: result?.candidates.map((x) => ({
      videoId: x.videoId,
      title: x.title,
      channel: x.channel,
      score: x.score,
      rank: x.rank,
    })),
  });
}

const firstPass = { ...spend, judgeCalls: judgeCalls() };

// --twice: the same songs again, sharing the mapping table and search cache, like a second
// conversion. Then once more after the songs left for review are confirmed (with their label),
// as a user does on the review screen: confirmed answers go to the mapping table
type Pass = { searches: number; units: number; judgeCalls: number };
let secondPass: Pass | null = null;
let afterReview: Pass | null = null;
const rerun = async (): Promise<Pass> => {
  spend.searches = 0;
  spend.units = 0;
  const judgedBefore = judgeCalls();
  for (const t of picks) await matchCase(t);
  return { ...spend, judgeCalls: judgeCalls() - judgedBefore };
};
if (twice && engine) {
  secondPass = await rerun();
  for (const [i, row] of rows.entries()) {
    const t = picks[i];
    const label = cases[i]!.youtubeIds?.[0];
    if (row.status !== 'needs_review' || !t || !label) continue;
    const canonicalTrackId = await mappings.upsertCanonical({ mbid: null });
    await mappings.save(
      { canonicalTrackId, videoId: label, title: '', channel: null, confidence: 1, source: 'user' },
      [aliasKey(t.artist, t.title)],
    );
  }
  afterReview = await rerun();
}

const pct = (n: number, d: number) => (d === 0 ? 'n/a' : `${((n / d) * 100).toFixed(1)}%`);
const parsedOkCount = rows.filter((r) => r.parsedOk).length;
const labelled = rows.filter((r) => r.engineCorrect !== null);
const baselineOk = labelled.filter((r) => r.baselineCorrect).length;
const engineOk = labelled.filter((r) => r.engineCorrect).length;
const review = labelled.filter((r) => r.status === 'needs_review').length;
const byLlm = labelled.filter((r) => r.decidedBy === 'llm').length;

for (const r of rows) {
  if (r.parsedOk && r.engineCorrect !== false) continue;
  const got = r.parsed ? `${r.parsed.artist ?? '?'} / ${r.parsed.title}` : '(missing)';
  const why = !r.parsedOk ? 'parse' : r.status === 'needs_review' ? 'review' : 'match';
  console.log(
    `✗ [${why}] ${r.input}\n    expected ${r.expected.artist} / ${r.expected.title}, got ${got}`,
  );
  if (why !== 'parse')
    console.log(
      `    picked ${r.picked?.title ?? '(none)'} [${r.picked?.channel ?? '?'}] (${r.picked?.score ?? '-'})`,
    );
}

// Threshold table: if the rule auto-accepted every top score >= t, how many tracks would it
// decide (coverage) and how many of those would be right (precision)?
const thresholdTable = [];
const scored = labelled.filter((r) => r.topScore !== null);
for (let t = 0.3; t <= 0.951; t += 0.05) {
  const accepted = scored.filter((r) => r.topScore! >= t);
  thresholdTable.push({
    threshold: Number(t.toFixed(2)),
    coverage: scored.length ? accepted.length / scored.length : 0,
    precision: accepted.length
      ? accepted.filter((r) => r.topCorrect).length / accepted.length
      : null,
  });
}

const cost = claudeCalls.reduce((sum, x) => sum + x.costUsd, 0);
const summary = {
  at: new Date().toISOString(),
  mode,
  model: PARSE_MODEL,
  thresholds: THRESHOLDS,
  cases: cases.length,
  parsedTracks: tracks.length,
  parseAccuracy: parsedOkCount / cases.length,
  labelled: labelled.length,
  baselineAccuracy: labelled.length ? baselineOk / labelled.length : null,
  engineAccuracy: labelled.length ? engineOk / labelled.length : null,
  leftForReview: review,
  decidedByClaude: byLlm,
  claude: { calls: claudeCalls.length, costUsd: cost },
  youtube: { firstPass, secondPass, afterReview },
  liveSearches,
  skippedByCap,
};

console.log(
  `\nParse accuracy:          ${pct(parsedOkCount, cases.length)} (${parsedOkCount}/${cases.length})`,
);
if (parseOnly) {
  console.log('Matching: skipped (--parse-only)');
} else {
  console.log(
    `Baseline (first result): ${pct(baselineOk, labelled.length)} (${baselineOk}/${labelled.length} labelled)`,
  );
  console.log(
    `Engine (final pick):     ${pct(engineOk, labelled.length)} (${engineOk}/${labelled.length}); ${review} left for review, ${byLlm} decided by Claude`,
  );
  console.log('\nAuto-accept threshold   coverage   precision');
  for (const row of thresholdTable) {
    const mark = Math.abs(row.threshold - THRESHOLDS.autoAccept) < 0.001 ? '  <- current' : '';
    console.log(
      `  ${row.threshold.toFixed(2)}                  ${pct(row.coverage, 1).padStart(6)}     ${row.precision === null ? '   n/a' : pct(row.precision, 1).padStart(6)}${mark}`,
    );
  }
}
console.log(
  mode === 'replay'
    ? `\nClaude: ${claudeCalls.length} recorded calls replayed, nothing spent (they cost $${cost.toFixed(5)} when recorded)`
    : `\nClaude: ${claudeCalls.length} calls, $${cost.toFixed(5)} (mode: ${mode})`,
);

if (!parseOnly) {
  console.log(
    `\nFirst pass:  ${firstPass.searches} YouTube searches, ${firstPass.units} units, ${firstPass.judgeCalls} Claude arbitrations`,
  );
  if (secondPass) {
    console.log(
      `Second pass: ${secondPass.searches} YouTube searches, ${secondPass.units} units, ${secondPass.judgeCalls} Claude arbitrations (same songs again)`,
    );
  }
  if (afterReview) {
    console.log(
      `After review: ${afterReview.searches} YouTube searches, ${afterReview.units} units, ${afterReview.judgeCalls} Claude arbitrations (songs left for review confirmed first)`,
    );
  }
}
if (mode === 'fill' || mode === 'record') {
  console.log(
    `Live YouTube searches: ${liveSearches}${Number.isFinite(maxLiveSearches) ? ` (cap ${maxLiveSearches})` : ''}`,
  );
}
if (skippedByCap > 0) {
  console.log(
    `${skippedByCap} songs skipped by EVAL_MAX_LIVE_SEARCHES (${cappedSearches} searches refused): they count as not matched`,
  );
}

const outDir = join(root, 'eval', 'results');
mkdirSync(outDir, { recursive: true });
const outFile = join(outDir, `${summary.at.replace(/[:.]/g, '-')}.json`);
writeFileSync(outFile, JSON.stringify({ summary, thresholdTable, rows }, null, 2) + '\n');
console.log(`Saved ${outFile}`);
