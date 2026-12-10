import { createHash } from 'node:crypto';
import type { MusicBrainzClient, Recording } from '../adapters/musicbrainz.adapter.js';
import type { VideoDetails, VideoResult, YouTubeClient } from '../adapters/youtube.adapter.js';
import { failures, QuotaExhausted } from '../errors.js';
import { JUDGE_MODEL, type Arbiter } from '../llm/arbiter.js';
import type { LlmCallRecord } from '../llm/track-parser.js';
import type { DecidedBy, MappedVideo, MappingStore } from './mapping-store.js';
import { aliasKey } from './normalize.js';
import { decide, scoreCandidate, type ScoreBreakdown, type VideoCandidate } from './score.js';
import type { JudgeCache } from './semantic-cache.service.js';

export interface TrackInput {
  artist: string | null;
  /** Other names of the performer from parsing (金泰亨 -> V); see TrackQuery.artistAliases */
  artistAliases: string[];
  title: string;
  /** Romanized or English titles from parsing; used for a fallback search and for scoring */
  titleAliases: string[];
  version: string | null;
  /**
   * The video this track came from when the source is a YouTube playlist. Tried before any
   * search: when the rule accepts it, the track costs no search at all
   */
  sourceVideo?: VideoDetails | null;
}

export interface ScoredCandidate extends VideoCandidate {
  score: number;
  breakdown: ScoreBreakdown | null;
  /** Found by the "official" retry search, not the first one (its rank is within that search) */
  retry?: true;
}

export type MatchSource = 'mapping' | 'search' | 'playlist';

export interface MatchResult {
  status: 'matched' | 'needs_review' | 'failed';
  /** Best first; the selected one is `candidates[selected]` */
  candidates: ScoredCandidate[];
  selected: number | null;
  decidedBy: DecidedBy | null;
  canonicalTrackId: string | null;
  /**
   * mapping = answered by the mapping table: no YouTube search, no Claude.
   * playlist = the source playlist's own video, accepted by the rule without searching
   */
  source: MatchSource;
  searched: boolean;
}

export interface QuotaBudget {
  charge(cost: { searches?: number; units: number }): Promise<boolean>;
  markExhausted(): Promise<void>;
}

/** Caches raw search results per query, so a track left for review is not searched twice */
export interface SearchCache {
  get(query: string): Promise<VideoResult[] | null>;
  set(query: string, results: VideoResult[]): Promise<void>;
}

/** Per-job hooks: the job owner's role decides whether Claude may run; spend gets recorded */
export interface MatchContext {
  /** The job owner; their own manual picks win over the shared mapping */
  userId?: string;
  mayUseClaude(): Promise<boolean>;
  recordClaudeCall(call: LlmCallRecord): Promise<void>;
}

export interface MatchingDeps {
  mappings: MappingStore;
  youtube: YouTubeClient | null;
  musicbrainz: MusicBrainzClient | null;
  arbiter: Arbiter | null;
  quota: QuotaBudget;
  searchCache: SearchCache | null;
  /** Semantic cache in front of Claude's arbitration; null when turned off */
  judgeCache?: JudgeCache | null;
  /** Reports each cache lookup, for the hit-rate metrics */
  onCache?: (layer: 'mapping' | 'search' | 'semantic', hit: boolean) => void;
  warn: (message: string, extra: Record<string, unknown>) => void;
}

const SEARCH_RESULTS = 5;
/** Below this, Claude's pick is not trusted on its own and the track goes to manual review */
const MIN_JUDGE_CONFIDENCE = 0.7;

/**
 * The matching cascade from the spec, cheapest first:
 *   0. the user's own earlier pick for the song      (free; see mapping_votes)
 *   1. mapping table by normalized artist|title      (free)
 *   2. MusicBrainz -> canonical track -> mapping table (free, 1 req/s)
 *   2b. the source playlist's own video, unless it clearly disagrees (free)
 *   3. YouTube search, charged to the quota budget   (100 units; once more with "official"
 *      for a song that would otherwise go to review)
 *   4. rule score; Claude only when the rule is unsure, after the semantic cache
 * Every decided match is written back, so the next request for the song stops at step 1.
 */
export class MatchingEngine {
  constructor(private readonly deps: MatchingDeps) {}

  async match(track: TrackInput, ctx: MatchContext): Promise<MatchResult> {
    const result = await this.matchUncounted(track, ctx);
    this.deps.onCache?.('mapping', result.source === 'mapping');
    return result;
  }

  private async matchUncounted(track: TrackInput, ctx: MatchContext): Promise<MatchResult> {
    const key = aliasKey(track.artist, track.title);

    // 1. Exact key straight after parsing
    const byAlias = await this.deps.mappings.findByAlias(key);
    let canonicalTrackId = byAlias?.canonicalTrackId ?? null;
    const mine = await this.userChoice(canonicalTrackId, ctx);
    if (mine) return this.fromMapping(mine);
    if (byAlias?.video) return this.fromMapping(byAlias.video);

    // 2. MusicBrainz identifies the recording; its canonical track may already be mapped
    const recording = await this.lookupRecording(track);
    if (recording) {
      canonicalTrackId = await this.deps.mappings.upsertCanonical({
        mbid: recording.mbid,
        isrc: recording.isrc,
        artist: recording.artist,
        title: recording.title,
        durationMs: recording.durationMs,
        releaseGroupMbid: recording.releaseGroupMbid,
      });
      await this.deps.mappings.linkAlias(key, canonicalTrackId);
      const mapped =
        (await this.userChoice(canonicalTrackId, ctx)) ??
        (await this.deps.mappings.findByCanonical(canonicalTrackId));
      if (mapped) return this.fromMapping(mapped);
    }

    // 2b. A playlist source already names the video the user listened to, and the track was
    // parsed from its title. Keep it unless the two clearly disagree. Only a video the rule
    // would accept on its own is written to the shared mapping table: a lyric video or a live
    // cut is right for this user's playlist, not necessarily the best answer for everyone
    const source = track.sourceVideo
      ? this.score(track, recording, [{ ...track.sourceVideo, rank: 0 }])[0]!
      : null;
    const sourceRule = source ? decide([source.score]).kind : null;
    if (source && (sourceRule === 'accept' || sourceRule === 'judge')) {
      return {
        status: 'matched',
        candidates: [source],
        selected: 0,
        decidedBy: 'rule',
        canonicalTrackId:
          sourceRule === 'accept'
            ? await this.saveMatch(track, key, canonicalTrackId, source, 'rule', source.score)
            : canonicalTrackId,
        source: 'playlist',
        searched: false,
      };
    }

    // 3. Search YouTube, paying from the daily budget. The source video stays a candidate, so
    // the user can still pick it in review
    const found = await this.searchAndScore(track, recording);
    let candidates =
      source && !found.some((c) => c.videoId === source.videoId)
        ? [...found, source].sort((a, b) => b.score - a.score)
        : found;

    // 4. Rule first; Claude only for the uncertain middle
    let decision =
      candidates.length > 0 ? await this.choose(track, recording, candidates, ctx) : null;

    // 3b. Still undecided: the official upload is often just outside the top 5 (live clips,
    // fancams and lyric re-uploads crowd it out). One more search, "official" added, before
    // asking the user. Costs a search only for songs that would otherwise go to review
    if (!decision) {
      const more = await this.searchAndScore(track, recording, 'official');
      const added = more
        .filter((m) => !candidates.some((c) => c.videoId === m.videoId))
        .map((m) => ({ ...m, retry: true as const }));
      if (added.length > 0) {
        candidates = [...candidates, ...added].sort((a, b) => b.score - a.score);
        decision = await this.choose(track, recording, candidates, ctx);
      }
    }

    const base = { candidates, canonicalTrackId, source: 'search' as const, searched: true };
    if (candidates.length === 0) {
      return { ...base, status: 'failed', selected: null, decidedBy: null };
    }
    if (!decision) {
      // Not sure enough to decide: keep the best guess visible, let the user confirm (week 4)
      return { ...base, status: 'needs_review', selected: 0, decidedBy: null };
    }
    const { selected, decidedBy, confidence } = decision;

    canonicalTrackId = await this.saveMatch(
      track,
      key,
      canonicalTrackId,
      candidates[selected]!,
      decidedBy!,
      confidence,
    );
    return { ...base, canonicalTrackId, status: 'matched', selected, decidedBy };
  }

  /** Writes a decided match back to the mapping table; returns the canonical track id */
  private async saveMatch(
    track: TrackInput,
    key: string,
    canonicalTrackId: string | null,
    chosen: ScoredCandidate,
    decidedBy: DecidedBy,
    confidence: number,
  ): Promise<string> {
    const id =
      canonicalTrackId ??
      (await this.deps.mappings.upsertCanonical({
        mbid: null,
        isrc: null,
        artist: track.artist ?? '',
        title: track.title,
        durationMs: chosen.durationMs,
      }));
    await this.deps.mappings.save(
      {
        canonicalTrackId: id,
        videoId: chosen.videoId,
        title: chosen.title,
        channel: chosen.channel,
        confidence,
        source: decidedBy,
      },
      [key],
    );
    return id;
  }

  private async userChoice(canonicalTrackId: string | null, ctx: MatchContext) {
    if (!canonicalTrackId || !ctx.userId) return null;
    return this.deps.mappings.findUserChoice(canonicalTrackId, ctx.userId);
  }

  private fromMapping(video: MappedVideo): MatchResult {
    return {
      status: 'matched',
      candidates: [
        {
          videoId: video.videoId,
          title: video.title,
          channel: video.channel,
          durationMs: null,
          rank: 0,
          score: video.confidence,
          breakdown: null,
        },
      ],
      selected: 0,
      decidedBy: video.source,
      canonicalTrackId: video.canonicalTrackId,
      source: 'mapping',
      searched: false,
    };
  }

  /** MusicBrainz is an enrichment: when it is down or unconfigured, matching goes on without it */
  private async lookupRecording(track: TrackInput): Promise<Recording | null> {
    if (!this.deps.musicbrainz) return null;
    try {
      return await this.deps.musicbrainz.findRecording(track.artist, track.title);
    } catch (err) {
      this.deps.warn('MusicBrainz lookup failed; matching without it', {
        err: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /** The rule's pick, or Claude's when the rule is unsure; null when neither is confident */
  private async choose(
    track: TrackInput,
    recording: Recording | null,
    candidates: ScoredCandidate[],
    ctx: MatchContext,
  ): Promise<{ selected: number; decidedBy: DecidedBy; confidence: number } | null> {
    const rule = decide(candidates.map((c) => c.score));
    if (rule.kind === 'accept') {
      return { selected: rule.index, decidedBy: 'rule', confidence: candidates[rule.index]!.score };
    }
    if (rule.kind !== 'judge') return null;
    const verdict = await this.judge(track, recording, candidates, ctx);
    if (verdict && verdict.index !== null && verdict.confidence >= MIN_JUDGE_CONFIDENCE) {
      return { selected: verdict.index, decidedBy: 'llm', confidence: verdict.confidence };
    }
    return null;
  }

  /** `extra` is appended to every query (the "official" retry) */
  private async searchAndScore(track: TrackInput, recording: Recording | null, extra?: string) {
    const youtube = this.deps.youtube;
    if (!youtube) throw failures.youtubeNotConfigured();
    const queryFor = (title: string) =>
      [track.artist, title, track.version, extra].filter(Boolean).join(' ');

    let results = await this.search(queryFor(track.title));
    // The Data API returns nothing for some titles the website finds (seen with
    // 丸ノ内サディスティック and 歌舞伎町の女王, even with safeSearch off); the romanized or
    // English title usually works. One extra search, only when the first found nothing
    const fallback = track.titleAliases[0];
    if (results.length === 0 && fallback) results = await this.search(queryFor(fallback));

    // Durations sharpen the score but are optional: skip them rather than wait for quota
    let durations = new Map<string, number>();
    if (results.length > 0 && (await this.deps.quota.charge({ units: 1 }))) {
      durations = await youtube.durations(results.map((r) => r.videoId)).catch(() => durations);
    }

    return this.score(
      track,
      recording,
      results.map((r, rank) => ({ ...r, durationMs: durations.get(r.videoId) ?? null, rank })),
    );
  }

  /** Rule scores, best first */
  private score(
    track: TrackInput,
    recording: Recording | null,
    videos: VideoCandidate[],
  ): ScoredCandidate[] {
    const query = {
      ...track,
      // Every known name of the performer: from parsing, plus MusicBrainz when it found one
      artistAliases: [...new Set([...track.artistAliases, ...(recording?.artistNames ?? [])])],
      durationMs: recording?.durationMs ?? null,
    };
    return videos
      .map((video) => {
        const breakdown = scoreCandidate(query, video);
        return { ...video, score: breakdown.score, breakdown };
      })
      .sort((a, b) => b.score - a.score);
  }

  /** One search.list call, charged to the budget first; results cached per exact query */
  private async search(query: string): Promise<VideoResult[]> {
    const cached = await this.deps.searchCache?.get(query);
    if (this.deps.searchCache) this.deps.onCache?.('search', !!cached);
    if (cached) return cached;
    if (!(await this.deps.quota.charge({ searches: 1, units: 100 }))) {
      throw new QuotaExhausted('youtube');
    }
    let results: VideoResult[];
    try {
      results = await this.deps.youtube!.search(query, SEARCH_RESULTS);
    } catch (err) {
      if (err instanceof QuotaExhausted) await this.deps.quota.markExhausted();
      throw err;
    }
    await this.deps.searchCache?.set(query, results);
    return results;
  }

  private async judge(
    track: TrackInput,
    recording: Recording | null,
    candidates: ScoredCandidate[],
    ctx: MatchContext,
  ) {
    const query = {
      ...track,
      artistAliases: [...new Set([...track.artistAliases, ...(recording?.artistNames ?? [])])],
      durationMs: recording?.durationMs ?? null,
    };

    // The semantic cache first: a verdict Claude already gave for this song, written another
    // way, costs nothing (and works even once the day's Claude budget is spent)
    let cache = this.deps.judgeCache ?? null;
    if (cache) {
      const started = Date.now();
      try {
        const hit = await cache.find(query, candidates);
        this.deps.onCache?.('semantic', !!hit);
        if (hit) {
          await ctx.recordClaudeCall({
            model: JUDGE_MODEL,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            latencyMs: Date.now() - started,
            cacheLayer: 'semantic',
          });
          return { index: hit.index, confidence: hit.confidence };
        }
      } catch (err) {
        // A cache outage (embedding model, Redis) only means asking Claude as before
        this.deps.warn('Semantic cache lookup failed; asking Claude', {
          err: err instanceof Error ? err.message : String(err),
        });
        cache = null;
      }
    }

    try {
      if (!this.deps.arbiter || !(await ctx.mayUseClaude())) return null;
      const verdict = await this.deps.arbiter.choose(query, candidates);
      await ctx.recordClaudeCall(verdict.call);
      // Only confident answers are worth reusing; refusals and doubts are asked again
      if (cache && verdict.index !== null && verdict.confidence >= MIN_JUDGE_CONFIDENCE) {
        await cache
          .save(query, candidates[verdict.index]!, verdict.confidence)
          .catch((err: unknown) =>
            this.deps.warn('Semantic cache save failed', {
              err: err instanceof Error ? err.message : String(err),
            }),
          );
      }
      return verdict;
    } catch (err) {
      // Arbitration is an upgrade over manual review, never a reason to fail the job
      this.deps.warn('Claude arbitration failed; leaving the track for review', {
        err: err instanceof Error ? err.message : String(err),
      });
      return null;
    } finally {
      await cache?.release(query, candidates).catch(() => undefined);
    }
  }
}

/**
 * Redis-backed SearchCache keyed by a hash of the exact query. Results stay 7 days; an empty
 * result only 1 day, so a song YouTube could not find gets another chance tomorrow
 */
export function redisSearchCache(redis: {
  get(k: string): Promise<string | null>;
  set(k: string, v: string, mode: 'EX', s: number): Promise<unknown>;
}): SearchCache {
  const key = (q: string) => `ycache:search:${createHash('sha1').update(q).digest('hex')}`;
  return {
    async get(q) {
      const hit = await redis.get(key(q));
      return hit ? (JSON.parse(hit) as VideoResult[]) : null;
    },
    async set(q, results) {
      const days = results.length === 0 ? 1 : 7;
      await redis.set(key(q), JSON.stringify(results), 'EX', days * 24 * 60 * 60);
    },
  };
}
