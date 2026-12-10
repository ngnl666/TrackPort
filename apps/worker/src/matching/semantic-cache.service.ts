import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import { songText, type Embedder } from './embedding.service.js';
import { confirmsCachedVideo, type TrackQuery, type VideoCandidate } from './score.js';

/**
 * Cosine distance at or below which a cached verdict may be reused, before the exact checks.
 * From `pnpm --filter @trackport/worker scache:curve` (2026-12-10, multilingual-e5-small, 124
 * differently written requests, 100 hard negatives): with the exact checks there are no false
 * hits up to 0.11, and at 0.08 34-60% of the requests hit (no aliases / full aliases). Without
 * the exact checks 0.08 would return another song's answer for 24% of the hits.
 */
export const SCACHE_MAX_DISTANCE = 0.08;
/** Bump when the arbiter's prompt or model changes: old verdicts then simply stop matching */
export const JUDGE_PROMPT_VERSION = 'judge_v1';
const TTL_S = 7 * 24 * 60 * 60;
const INDEX = 'idx:scache';
const PREFIX = 'scache:';

export interface JudgeCacheOptions {
  /** Hit sampling for the audit; tests pass () => 1 to never sample */
  random?: () => number;
  /** Key prefix and index name; the eval scripts use their own so they never touch production's */
  prefix?: string;
  index?: string;
}
/** Nearest entries fetched per lookup: the closest may fail the exact checks */
const KNN = 5;
/** Share of hits kept for the offline audit (spec: re-judge 5% of hits with Claude) */
const AUDIT_RATE = 0.05;
export const AUDIT_KEY = 'scache:audit';
const LOCK_TTL_S = 30;
const LOCK_WAIT_MS = 5_000;

export interface CachedVerdict {
  /** Index into the candidates the lookup was given */
  index: number;
  confidence: number;
  distance: number;
}

/** What the matching engine needs: reuse a verdict, or remember a new one */
export interface JudgeCache {
  /**
   * A reusable verdict, or null. On a miss the caller holds a short lock for this request, so a
   * concurrent identical request waits for its answer instead of calling Claude too; `save`
   * or `release` frees it.
   */
  find(track: TrackQuery, candidates: VideoCandidate[]): Promise<CachedVerdict | null>;
  save(track: TrackQuery, chosen: VideoCandidate, confidence: number): Promise<void>;
  release(track: TrackQuery, candidates: VideoCandidate[]): Promise<void>;
}

/**
 * Semantic cache for Claude's match arbitration on Redis 8's vector index (HNSW, cosine).
 *
 * One entry per confident verdict: "for this song, video V is the right one". Which fields may
 * differ and which must match exactly is the whole design:
 *   - by meaning: the song text ("周杰倫 晴天" ~ "周杰伦 晴天" ~ "Jay Chou 晴天"), within
 *     SCACHE_MAX_DISTANCE;
 *   - exactly (TAG filters): the prompt version, the requested version (live, remix...), and
 *     the video, which must be one of this request's candidates, so "A is right" is never
 *     applied to B;
 *   - exactly, after the vector search: confirmsCachedVideo (the video names this title, the
 *     cached title appears in this one), because embeddings put 七里香 as close to 稻香 as to
 *     its own other spellings.
 */
export class RedisJudgeCache implements JudgeCache {
  private ready: Promise<void> | null = null;

  private readonly random: () => number;
  private readonly prefix: string;
  private readonly index: string;

  constructor(
    private readonly redis: Redis,
    private readonly embedder: Embedder,
    options: JudgeCacheOptions = {},
  ) {
    this.random = options.random ?? Math.random;
    this.prefix = options.prefix ?? PREFIX;
    this.index = options.index ?? INDEX;
  }

  async find(track: TrackQuery, candidates: VideoCandidate[]): Promise<CachedVerdict | null> {
    if (candidates.length === 0) return null;
    await this.ensureIndex();
    const [vector] = await this.embedder.embed([songText(track.artist, track.title)]);
    const hit = await this.search(track, candidates, vector!);
    if (hit) return hit;

    // Miss: take the lock, or wait briefly for whoever holds it to save an answer
    const lock = this.lockKey(track, candidates);
    if (await this.redis.set(lock, '1', 'EX', LOCK_TTL_S, 'NX')) return null;
    for (let waited = 0; waited < LOCK_WAIT_MS; waited += 250) {
      await new Promise((r) => setTimeout(r, 250));
      const answered = await this.search(track, candidates, vector!);
      if (answered || !(await this.redis.exists(lock))) return answered;
    }
    return null;
  }

  async save(track: TrackQuery, chosen: VideoCandidate, confidence: number): Promise<void> {
    await this.ensureIndex();
    const text = songText(track.artist, track.title);
    const [vector] = await this.embedder.embed([text]);
    const version = versionTag(track.version);
    const key = `${this.prefix}judge:${sha1(`${JUDGE_PROMPT_VERSION}|${version}|${chosen.videoId}|${text}`)}`;
    await this.redis
      .multi()
      .hset(key, {
        purpose: 'judge',
        prompt_version: JUDGE_PROMPT_VERSION,
        version,
        candidate_id: chosen.videoId,
        embedding: Buffer.from(vector!.buffer, vector!.byteOffset, vector!.byteLength),
        titles: JSON.stringify([track.title, ...track.titleAliases]),
        confidence: String(confidence),
      })
      .expire(key, TTL_S)
      .exec();
  }

  async release(track: TrackQuery, candidates: VideoCandidate[]): Promise<void> {
    await this.redis.del(this.lockKey(track, candidates));
  }

  private async search(
    track: TrackQuery,
    candidates: VideoCandidate[],
    vector: Float32Array,
  ): Promise<CachedVerdict | null> {
    const ids = [...new Set(candidates.map((c) => c.videoId))].map(escapeTag).join('|');
    const query =
      `(@purpose:{judge} @prompt_version:{${JUDGE_PROMPT_VERSION}} ` +
      `@version:{${versionTag(track.version)}} @candidate_id:{${ids}})` +
      `=>[KNN ${KNN} @embedding $vec AS dist]`;
    const reply = await this.redis.call(
      'FT.SEARCH',
      this.index,
      query,
      'PARAMS',
      '2',
      'vec',
      Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength),
      'SORTBY',
      'dist',
      'RETURN',
      '4',
      'candidate_id',
      'titles',
      'confidence',
      'dist',
      'DIALECT',
      '2',
    );

    for (const fields of searchRows(reply)) {
      const distance = Number(fields.dist);
      if (!(distance <= SCACHE_MAX_DISTANCE)) break; // sorted: the rest are farther
      const index = candidates.findIndex((c) => c.videoId === fields.candidate_id);
      const cachedTitles = JSON.parse(fields.titles ?? '[]') as string[];
      if (index === -1 || !confirmsCachedVideo(track, candidates[index]!, cachedTitles)) continue;
      const verdict = { index, confidence: Number(fields.confidence), distance };
      if (this.random() < AUDIT_RATE) await this.audit(track, candidates, verdict);
      return verdict;
    }
    return null;
  }

  /** Kept for scripts/scache-audit.ts, which asks Claude again to estimate the false-hit rate */
  private async audit(track: TrackQuery, candidates: VideoCandidate[], verdict: CachedVerdict) {
    await this.redis
      .multi()
      .lpush(
        AUDIT_KEY,
        JSON.stringify({ track, candidates, verdict, at: new Date().toISOString() }),
      )
      .ltrim(AUDIT_KEY, 0, 999)
      .expire(AUDIT_KEY, 30 * 24 * 60 * 60)
      .exec();
  }

  private lockKey(track: TrackQuery, candidates: VideoCandidate[]) {
    const ids = candidates
      .map((c) => c.videoId)
      .sort()
      .join(',');
    return `${this.prefix}lock:${sha1(`${songText(track.artist, track.title)}|${versionTag(track.version)}|${ids}`)}`;
  }

  /** Created once per process; an existing index is fine */
  private ensureIndex(): Promise<void> {
    this.ready ??= this.redis
      .call(
        'FT.CREATE',
        this.index,
        'ON',
        'HASH',
        'PREFIX',
        '1',
        this.prefix,
        'SCHEMA',
        'purpose',
        'TAG',
        'prompt_version',
        'TAG',
        'version',
        'TAG',
        'candidate_id',
        'TAG',
        'CASESENSITIVE',
        'embedding',
        'VECTOR',
        'HNSW',
        '6',
        'TYPE',
        'FLOAT32',
        'DIM',
        String(this.embedder.dim),
        'DISTANCE_METRIC',
        'COSINE',
      )
      .then(
        () => undefined,
        (err: unknown) => {
          if (err instanceof Error && /already exists/i.test(err.message)) return;
          this.ready = null;
          throw err;
        },
      );
    return this.ready;
  }
}

const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');

/** The requested version as a TAG value: "original" or a short hash of the normalized text */
function versionTag(version: string | null): string {
  const v = version?.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  return v ? `v${sha1(v).slice(0, 12)}` : 'original';
}

/** TAG query values escape punctuation; YouTube ids contain - and _ */
const escapeTag = (s: string) => s.replace(/[^A-Za-z0-9_]/g, '\\$&');

/**
 * The returned fields of each FT.SEARCH row, best first. RESP2 replies are
 * [total, key, [field, value...], ...]; RESP3 (ioredis 6's default) gives
 * [..., "results", [["id", key, "extra_attributes", [field, value...], ...], ...], ...].
 */
function searchRows(reply: unknown): Record<string, string>[] {
  if (!Array.isArray(reply)) return [];
  if (typeof reply[0] === 'number') {
    const rows: Record<string, string>[] = [];
    for (let i = 2; i < reply.length; i += 2) rows.push(toRecord(reply[i] as string[]));
    return rows;
  }
  const results = toRecordAny(reply).results;
  if (!Array.isArray(results)) return [];
  return results.map((row) =>
    toRecord((toRecordAny(row as unknown[]).extra_attributes ?? []) as string[]),
  );
}

function toRecordAny(flat: unknown[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i + 1 < flat.length; i += 2) out[String(flat[i])] = flat[i + 1];
  return out;
}

function toRecord(flat: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < flat.length; i += 2) out[flat[i]!] = flat[i + 1]!;
  return out;
}
