/**
 * Runs the week-2 pipeline over the labelled eval set and reports accuracy.
 *
 *   pnpm --filter @trackport/worker build
 *   pnpm --filter @trackport/worker eval                # parse + YouTube search
 *   pnpm --filter @trackport/worker eval --parse-only   # Claude only, spends no YouTube quota
 *
 * Reads eval/dataset.jsonl (see eval/README.md), needs ANTHROPIC_API_KEY (and YOUTUBE_API_KEY
 * unless --parse-only) from the root .env, and writes the full result to eval/results/.
 * Plain Node type stripping runs this file, so it uses erasable TypeScript only.
 */
import Anthropic from '@anthropic-ai/sdk';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ClaudeTrackParser,
  PARSE_MODEL,
  YouTubeVideoSearch,
  type ParsedTrack,
} from '../dist/index.js';

interface Case {
  input: string;
  /** Accepted spellings; the first is the canonical one */
  artist: string[];
  title: string[];
  /** The correct YouTube video, when labelled */
  youtubeId?: string;
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const datasetPath = join(root, 'eval', 'dataset.jsonl');
const parseOnly = process.argv.includes('--parse-only');

if (!existsSync(datasetPath)) {
  console.error(
    `Missing ${datasetPath}. Copy eval/dataset.example.jsonl and label it (eval/README.md).`,
  );
  process.exit(1);
}
const apiKey = process.env.ANTHROPIC_API_KEY;
const youtubeKey = process.env.YOUTUBE_API_KEY;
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
      youtubeId: typeof raw.youtubeId === 'string' ? raw.youtubeId : undefined,
    };
  });

/** Case, width, spacing and punctuation never decide a match */
const norm = (s: string | null) =>
  (s ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
const matchesAny = (got: string | null, accepted: string[]) =>
  accepted.some((a) => norm(a) === norm(got));

const parser = new ClaudeTrackParser(new Anthropic({ apiKey }));
const { tracks, call } = await parser.parseText(cases.map((c) => c.input).join('\n'));

// The parser keeps input order; match each case to the parsed track that came from its line
const used = new Set<number>();
const pick = (c: Case, i: number): ParsedTrack | null => {
  const byRaw = tracks.findIndex(
    (t, j) => !used.has(j) && norm(c.input).includes(norm(t.raw)) && norm(t.raw) !== '',
  );
  const j = byRaw >= 0 ? byRaw : !used.has(i) && i < tracks.length ? i : -1;
  if (j < 0) return null;
  used.add(j);
  return tracks[j] ?? null;
};

const search = parseOnly ? null : new YouTubeVideoSearch(youtubeKey!);
const rows = [];
for (const [i, c] of cases.entries()) {
  const t = pick(c, i);
  const parsedOk = !!t && matchesAny(t.artist, c.artist) && matchesAny(t.title, c.title);
  let videoId: string | null = null;
  if (search && t) {
    const query = [t.artist, t.title, t.version].filter(Boolean).join(' ');
    videoId = (await search.first(query))?.videoId ?? null;
  }
  rows.push({
    input: c.input,
    expected: { artist: c.artist[0], title: c.title[0], youtubeId: c.youtubeId ?? null },
    parsed: t
      ? { artist: t.artist, title: t.title, version: t.version, confidence: t.confidence }
      : null,
    parsedOk,
    videoId,
    matchOk: c.youtubeId && search ? videoId === c.youtubeId : null,
  });
}

const pct = (n: number, d: number) => (d === 0 ? 'n/a' : `${((n / d) * 100).toFixed(1)}%`);
const parsedOk = rows.filter((r) => r.parsedOk).length;
const labelled = rows.filter((r) => r.matchOk !== null);
const matchedOk = labelled.filter((r) => r.matchOk).length;

for (const r of rows) {
  if (r.parsedOk && r.matchOk !== false) continue;
  const got = r.parsed ? `${r.parsed.artist ?? '?'} / ${r.parsed.title}` : '(missing)';
  const why = !r.parsedOk ? 'parse' : 'match';
  console.log(
    `✗ [${why}] ${r.input}\n    expected ${r.expected.artist} / ${r.expected.title}, got ${got}`,
  );
}

const summary = {
  at: new Date().toISOString(),
  model: PARSE_MODEL,
  cases: cases.length,
  parsedTracks: tracks.length,
  parseAccuracy: parsedOk / cases.length,
  matchAccuracy: labelled.length ? matchedOk / labelled.length : null,
  matchLabelled: labelled.length,
  youtubeSearches: search ? rows.filter((r) => r.parsed).length : 0,
  claude: {
    inputTokens: call.inputTokens,
    outputTokens: call.outputTokens,
    costUsd: call.costUsd,
    latencyMs: call.latencyMs,
  },
};
console.log(`\nParse accuracy: ${pct(parsedOk, cases.length)} (${parsedOk}/${cases.length})`);
console.log(
  parseOnly
    ? 'Match accuracy: skipped (--parse-only)'
    : `Match accuracy: ${pct(matchedOk, labelled.length)} (${matchedOk}/${labelled.length} labelled)`,
);
console.log(
  `Claude: ${call.inputTokens} in / ${call.outputTokens} out, $${call.costUsd.toFixed(5)}`,
);

const outDir = join(root, 'eval', 'results');
mkdirSync(outDir, { recursive: true });
const outFile = join(outDir, `${summary.at.replace(/[:.]/g, '-')}.json`);
writeFileSync(outFile, JSON.stringify({ summary, rows }, null, 2) + '\n');
console.log(`Saved ${outFile}`);
