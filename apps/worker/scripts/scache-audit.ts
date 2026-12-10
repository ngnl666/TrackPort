/**
 * Offline audit of the semantic cache (spec: re-judge 5% of hits with Claude to estimate the
 * false-hit rate). RedisJudgeCache samples 5% of its hits into the scache:audit list; this asks
 * Claude the same question again for each sample and reports how often the cached answer
 * disagrees with a fresh one.
 *
 *   pnpm --filter @trackport/worker build
 *   pnpm --filter @trackport/worker scache:audit [--limit=50]
 *
 * Costs one Haiku call per sample (about $0.0003). Reads the list without removing it.
 */
import Anthropic from '@anthropic-ai/sdk';
import { Redis } from 'ioredis';
import { AUDIT_KEY, ClaudeArbiter } from '../dist/index.js';

interface Sample {
  track: {
    artist: string | null;
    artistAliases: string[];
    title: string;
    titleAliases: string[];
    version: string | null;
    durationMs: number | null;
  };
  candidates: {
    videoId: string;
    title: string;
    channel: string | null;
    durationMs: number | null;
  }[];
  verdict: { index: number; confidence: number; distance: number };
  at: string;
}

const limit = Number(
  process.argv.find((a) => a.startsWith('--limit='))?.slice('--limit='.length) ?? 50,
);
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
const samples = (await redis.lrange(AUDIT_KEY, 0, limit - 1)).map((s) => JSON.parse(s) as Sample);
await redis.quit();
if (samples.length === 0) {
  console.log('No audit samples yet: the cache records 5% of its hits.');
  process.exit(0);
}

const arbiter = new ClaudeArbiter(new Anthropic());
let agree = 0;
let cost = 0;
for (const s of samples) {
  const fresh = await arbiter.choose(s.track, s.candidates);
  cost += fresh.call.costUsd;
  const same = fresh.index === s.verdict.index;
  if (same) agree++;
  const name = `${s.track.artist ?? '?'} / ${s.track.title}`;
  const cached = s.candidates[s.verdict.index]?.title ?? '?';
  const now = fresh.index === null ? 'none of them' : (s.candidates[fresh.index]?.title ?? '?');
  console.log(
    `${same ? '✓' : '✗'} ${name} (distance ${s.verdict.distance.toFixed(3)}): cached "${cached}"${same ? '' : `, Claude now says "${now}"`}`,
  );
}
const n = samples.length;
console.log(
  `\n${n} sampled hits: ${agree} agree, ${n - agree} disagree (estimated false-hit rate ${(((n - agree) / n) * 100).toFixed(1)}%); Claude $${cost.toFixed(4)}`,
);
