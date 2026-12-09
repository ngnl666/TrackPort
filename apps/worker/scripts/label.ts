/**
 * Labels eval/dataset.jsonl from the search results that `eval` already recorded, so finding
 * each song's correct video costs no quota and no trips to youtube.com.
 *
 *   EXTERNAL_API_MODE=record pnpm --filter @trackport/worker eval   # once: records searches
 *   pnpm --filter @trackport/worker eval:label                      # pick videos, offline
 *   EXTERNAL_API_MODE=replay pnpm --filter @trackport/worker eval   # accuracy, offline
 *
 * For every case without a youtubeId it replays the same parse and the same YouTube search the
 * matching engine made, and lists the videos in YouTube's own order (no scores, so the system's
 * opinion does not steer the label). The dataset is saved after every answer.
 * Plain Node type stripping runs this file, so it uses erasable TypeScript only.
 */
import Anthropic from '@anthropic-ai/sdk';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  ClaudeTrackParser,
  createRecordingFetch,
  YouTubeApi,
  type VideoResult,
} from '../dist/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
// EVAL_DATASET points at another file, e.g. a small dataset to try the pipeline on
const datasetPath = process.env.EVAL_DATASET ?? join(root, 'eval', 'dataset.jsonl');
const fixtures = join(here, '..', 'fixtures', 'http');
// Replay only: labelling must never spend quota
const fetchFn = createRecordingFetch('replay', fixtures);

if (!existsSync(datasetPath)) {
  console.error(`Missing ${datasetPath}`);
  process.exit(1);
}

const lines = readFileSync(datasetPath, 'utf8')
  .split('\n')
  .filter((l) => l.trim() !== '');
const rows = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
const unlabelled = (r: Record<string, unknown>) =>
  r.youtubeId === undefined || r.youtubeId === null || r.youtubeId === '';

const save = () => {
  const tmp = `${datasetPath}.tmp`;
  writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  renameSync(tmp, datasetPath); // atomic: an interrupted run never leaves half a file
};

// The same parse request eval made: identical inputs in the same order hit the same fixture
let tracks;
try {
  const parser = new ClaudeTrackParser(
    new Anthropic({ apiKey: 'replay', fetch: fetchFn, maxRetries: 0 }),
  );
  ({ tracks } = await parser.parseText(rows.map((r) => String(r.input)).join('\n')));
} catch (err) {
  console.error(
    'No recorded parse for this dataset. Run eval once with EXTERNAL_API_MODE=record first ' +
      '(and again after changing any input line).\n' +
      String(err instanceof Error ? err.message : err),
  );
  process.exit(1);
}

const youtube = new YouTubeApi('replay', fetchFn);
const minutes = (ms: number | undefined) =>
  ms === undefined
    ? '?:??'
    : `${Math.floor(ms / 60000)}:${String(Math.round((ms % 60000) / 1000)).padStart(2, '0')}`;
const VIDEO_ID = /(?:v=|youtu\.be\/|shorts\/)?([A-Za-z0-9_-]{11})(?:[?&#].*)?$/;

// An async line iterator buffers input, so answers typed (or piped) ahead are never lost
const rl = createInterface({ input: process.stdin });
const lines_ = rl[Symbol.asyncIterator]();
const ask = async (prompt: string): Promise<string> => {
  process.stdout.write(prompt);
  const next = await lines_.next();
  return next.done ? 'q' : String(next.value); // end of input: save and stop
};
const todo = rows.map((r, i) => ({ r, i })).filter(({ r }) => unlabelled(r));
console.log(`${todo.length} of ${rows.length} songs need a label. Answers are saved as you go.\n`);

for (const [n, { r, i }] of todo.entries()) {
  const t = tracks[i];
  let results: VideoResult[] = [];
  if (t) {
    // Mirrors MatchingEngine.searchAndScore: original title first, romanized title if empty
    const queryFor = (title: string) => [t.artist, title, t.version].filter(Boolean).join(' ');
    try {
      results = await youtube.search(queryFor(t.title), 5);
      if (results.length === 0 && t.titleAliases[0]) {
        results = await youtube.search(queryFor(t.titleAliases[0]), 5);
      }
    } catch {
      results = []; // not recorded: paste the video yourself
    }
  }
  const durations = await youtube
    .durations(results.map((v) => v.videoId))
    .catch(() => new Map<string, number>());

  console.log(`── ${n + 1}/${todo.length}  ${String(r.input)}`);
  console.log(`   expected: ${[r.artist].flat()[0]} – ${[r.title].flat()[0]}`);
  if (results.length === 0) console.log('   (no recorded results: paste a URL or ID, or skip)');
  results.forEach((v, k) => {
    console.log(
      `   ${k + 1}. ${v.title}\n      ${v.channel ?? '?'} · ${minutes(durations.get(v.videoId))} · https://youtu.be/${v.videoId}`,
    );
  });

  for (;;) {
    const answer = (
      await ask('   選擇編號（可多選如 1,3）、貼上網址或 ID、Enter 略過、q 存檔離開：')
    ).trim();
    if (answer === '') break;
    if (answer.toLowerCase() === 'q') {
      rl.close();
      console.log('Saved. Run eval:label again to continue.');
      process.exit(0);
    }
    const picks = answer.split(/[,\s]+/).filter(Boolean);
    const ids = picks.map((p) =>
      /^\d$/.test(p) ? results[Number(p) - 1]?.videoId : VIDEO_ID.exec(p)?.[1],
    );
    if (ids.some((id) => !id)) {
      console.log('   看不懂這個回答，請再輸入一次。');
      continue;
    }
    rows[i]!.youtubeId = ids.length === 1 ? ids[0] : ids;
    save();
    break;
  }
  console.log('');
}
rl.close();
const left = rows.filter(unlabelled).length;
console.log(left === 0 ? 'All songs labelled.' : `${left} songs still without a label.`);
