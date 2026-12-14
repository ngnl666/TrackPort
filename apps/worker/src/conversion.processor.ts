import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { createHash } from 'node:crypto';
import { LIMITS, quotaPeriod, type JobStatus } from '@trackport/contracts';
import {
  and,
  asc,
  conversionJobs,
  eq,
  jobTracks,
  llmCalls,
  sql,
  trackCandidates,
  usageCounters,
  users,
  type Database,
} from '@trackport/db';
import {
  YOUTUBE_CLIENT,
  type VideoDetails,
  type YouTubeClient,
} from './adapters/youtube.adapter.js';
import { BudgetService } from './budget.service.js';
import { linkToVideos, playlistLine } from './playlist-source.js';
import { DB, REDIS } from './config.js';
import { METRICS, type Metrics } from './metrics.js';
import { failures, JobFailure, QuotaExhausted } from './errors.js';
import { JobEventsService } from './job-events.service.js';
import { releaseGroupOf, toJobTrack } from './job-view.js';
import { withoutImageData, type ScreenshotPayload } from './screenshot-payload.js';
import {
  IMAGE_PARSE_MODEL,
  IMAGE_PROMPT_VERSION,
  SCREENSHOT_PARSER,
  type ScreenshotParser,
} from './llm/screenshot-parser.js';
import {
  TRACK_PARSER,
  type LlmCallRecord,
  type ParsedTrack,
  type TrackParser,
} from './llm/track-parser.js';
import { MatchingEngine, type MatchContext, type QuotaBudget } from './matching/matching-engine.js';
import { YOUTUBE_QUOTA } from './matching/quota-budget.js';

type JobRow = typeof conversionJobs.$inferSelect;
type TrackRow = typeof jobTracks.$inferSelect;

/** source_payload of a youtube_playlist job; `videos` is filled once the playlist was read */
interface PlaylistPayload {
  url: string;
  playlistId: string;
  videos?: VideoDetails[];
  /** The playlist had more playable videos than a job takes; only the first ones were kept */
  truncated?: boolean;
}

/** Same images, same songs: a month is long enough to cover re-uploads of a shared screenshot */
const IMAGE_CACHE_TTL_S = 30 * 24 * 60 * 60;

/** Pages of 50 read at most: deleted and private entries are skipped, so read a little more */
const MAX_PLAYLIST_PAGES = 3;

/** Jobs in these states are finished for the pipeline; reviewing waits for the user */
const SETTLED: JobStatus[] = ['done', 'failed', 'reviewing'];

/**
 * parse -> match each track -> done (or reviewing when some tracks need the user).
 * Every step saves to Postgres before moving on, and a retried or resumed attempt skips what
 * is already saved, so a failure, or a wait for the YouTube quota, never repeats a Claude call
 * or a YouTube search that already succeeded.
 */
@Injectable()
export class ConversionProcessor {
  private readonly logger = new Logger(ConversionProcessor.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(TRACK_PARSER) private readonly parser: TrackParser | null,
    @Inject(MatchingEngine) private readonly engine: MatchingEngine,
    @Inject(BudgetService) private readonly budget: BudgetService,
    @Inject(JobEventsService) private readonly events: JobEventsService,
    @Inject(YOUTUBE_CLIENT) private readonly youtube: YouTubeClient | null,
    @Inject(YOUTUBE_QUOTA) private readonly quota: QuotaBudget,
    @Inject(SCREENSHOT_PARSER) private readonly screenshots: ScreenshotParser | null,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(METRICS) private readonly metrics: Metrics | null,
  ) {}

  async process(jobId: string): Promise<void> {
    const job = await this.db.query.conversionJobs.findFirst({
      where: eq(conversionJobs.id, jobId),
    });
    if (!job || SETTLED.includes(job.status)) return;
    const isAdmin = await this.isAdmin(job.userId);

    await this.parse(job, isAdmin);
    const needsReview = await this.match(job, isAdmin, await this.sourceVideos(job.id));
    const status = needsReview ? 'reviewing' : 'done';
    await this.setStatus(job.id, status);
    this.metrics?.jobsFinished.inc({ status });
    this.metrics?.jobSeconds.observe({ status }, (Date.now() - job.createdAt.getTime()) / 1000);
  }

  private async parse(job: JobRow, isAdmin: boolean): Promise<void> {
    const existing = await this.db
      .select({ id: jobTracks.id })
      .from(jobTracks)
      .where(eq(jobTracks.jobId, job.id))
      .limit(1);
    if (existing.length > 0) return; // parsed by an earlier attempt

    await this.setStatus(job.id, 'parsing');
    let tracks: ParsedTrack[];
    let sourceIds: (string | null)[] = [];
    if (job.sourceType === 'screenshot') {
      tracks = await this.parseScreenshots(job, isAdmin);
    } else {
      if (!this.parser) throw failures.parserNotConfigured();
      if (!isAdmin && (await this.budget.isExhausted())) throw failures.budgetExhausted();
      const videos = job.sourceType === 'youtube_playlist' ? await this.readPlaylist(job) : null;
      const text = videos
        ? videos.map(playlistLine).join('\n')
        : (job.sourcePayload as { text: string }).text;
      const parsed = await this.parser.parseText(text);
      // Record the spend before anything else can fail: the call has been billed either way
      await this.recordClaudeCall(job, 'parse_text', parsed.call);
      tracks = parsed.tracks;
      if (videos) sourceIds = linkToVideos(tracks, videos);
    }
    if (tracks.length === 0) throw failures.noTracks();

    const rows = await this.db
      .insert(jobTracks)
      .values(
        tracks.map((t, position) => ({
          jobId: job.id,
          position,
          rawText: t.raw,
          artist: t.artist,
          artistAliases: t.artistAliases,
          title: t.title,
          titleAliases: t.titleAliases,
          version: t.version,
          parseConfidence: t.confidence,
          sourceVideoId: sourceIds[position] ?? null,
        })),
      )
      .onConflictDoNothing()
      .returning();
    await this.events.publish(job.id, {
      type: 'tracks',
      tracks: rows.sort((a, b) => a.position - b.position).map((r) => toJobTrack(r, null)),
    });
    if (job.sourceType === 'screenshot') {
      // The songs are saved; keep only the hashes, not the user's images
      await this.db
        .update(conversionJobs)
        .set({ sourcePayload: withoutImageData(job.sourcePayload as ScreenshotPayload) })
        .where(eq(conversionJobs.id, job.id));
    }
  }

  /**
   * Sonnet reads the screenshots, unless the exact same images were read before: the cache key
   * is the SHA-256 of every image in order (spec: screenshots get an exact cache, never a
   * semantic one; two different images must never share an answer).
   */
  private async parseScreenshots(job: JobRow, isAdmin: boolean): Promise<ParsedTrack[]> {
    const { images } = job.sourcePayload as ScreenshotPayload;
    const key = `icache:${IMAGE_PROMPT_VERSION}:${createHash('sha256')
      .update(images.map((i) => i.sha256).join(','))
      .digest('hex')}`;
    const cached = await this.redis.get(key);
    this.metrics?.cache('exact_image', !!cached);
    if (cached) {
      await this.recordClaudeCall(job, 'parse_image', {
        model: IMAGE_PARSE_MODEL,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        latencyMs: 0,
        cacheLayer: 'exact_image',
      });
      return JSON.parse(cached) as ParsedTrack[];
    }

    if (!this.screenshots) throw failures.parserNotConfigured();
    if (!isAdmin && (await this.budget.isExhausted())) throw failures.budgetExhausted();
    if (images.some((i) => !i.data)) throw failures.imagesGone();
    const { tracks, call } = await this.screenshots.parseImages(
      images.map((i) => ({ mediaType: i.mediaType, data: i.data! })),
    );
    await this.recordClaudeCall(job, 'parse_image', call);
    if (tracks.length > 0)
      await this.redis.set(key, JSON.stringify(tracks), 'EX', IMAGE_CACHE_TTL_S);
    return tracks;
  }

  /**
   * Reads the source playlist (1 unit per page of 50, plus 1 for durations) and saves the
   * videos on the job, so matching can try each track's own video before searching.
   */
  private async readPlaylist(job: JobRow): Promise<VideoDetails[]> {
    const youtube = this.youtube;
    if (!youtube) throw failures.youtubeNotConfigured();
    const payload = job.sourcePayload as PlaylistPayload;
    const max = LIMITS.maxTracksPerJob;

    const found: Omit<VideoDetails, 'durationMs'>[] = [];
    const seen = new Set<string>();
    let pageToken: string | null = null;
    for (let page = 0; page < MAX_PLAYLIST_PAGES && found.length <= max; page++) {
      const result = await this.chargeAndCall(() =>
        youtube.playlistPage(payload.playlistId, pageToken),
      );
      for (const v of result.items) {
        if (!seen.has(v.videoId)) {
          seen.add(v.videoId);
          found.push(v);
        }
      }
      pageToken = result.nextPageToken;
      if (!pageToken) break;
    }
    if (found.length === 0) throw failures.emptyPlaylist();

    const kept = found.slice(0, max);
    // Durations sharpen the rule score; the playlist works without them
    const durations = await this.chargeAndCall(() =>
      youtube.durations(kept.map((v) => v.videoId)),
    ).catch(() => new Map<string, number>());
    const videos = kept.map((v) => ({ ...v, durationMs: durations.get(v.videoId) ?? null }));
    await this.db
      .update(conversionJobs)
      .set({
        sourcePayload: {
          ...payload,
          videos,
          truncated: found.length > max || pageToken !== null,
        } satisfies PlaylistPayload,
      })
      .where(eq(conversionJobs.id, job.id));
    return videos;
  }

  /** One 1-unit YouTube call, charged to the shared budget first like every other call */
  private async chargeAndCall<T>(call: () => Promise<T>): Promise<T> {
    if (!(await this.quota.charge({ units: 1 }))) throw new QuotaExhausted('youtube');
    try {
      return await call();
    } catch (err) {
      if (err instanceof QuotaExhausted) await this.quota.markExhausted();
      throw err;
    }
  }

  /** The playlist's videos by id; empty for other sources */
  private async sourceVideos(jobId: string): Promise<Map<string, VideoDetails>> {
    const job = await this.db.query.conversionJobs.findFirst({
      where: eq(conversionJobs.id, jobId),
    });
    const videos =
      job?.sourceType === 'youtube_playlist'
        ? ((job.sourcePayload as PlaylistPayload).videos ?? [])
        : [];
    return new Map(videos.map((v) => [v.videoId, v]));
  }

  /** Returns whether any track is left for manual review */
  private async match(
    job: JobRow,
    isAdmin: boolean,
    sources: Map<string, VideoDetails>,
  ): Promise<boolean> {
    await this.setStatus(job.id, 'matching');
    const ctx: MatchContext = {
      userId: job.userId,
      mayUseClaude: async () => isAdmin || !(await this.budget.isExhausted()),
      recordClaudeCall: (call) => this.recordClaudeCall(job, 'judge', call),
    };
    const pending = await this.db
      .select()
      .from(jobTracks)
      .where(and(eq(jobTracks.jobId, job.id), eq(jobTracks.status, 'pending')))
      .orderBy(asc(jobTracks.position));

    // A QuotaExhausted thrown here leaves the remaining tracks pending; the delayed job resumes
    for (const track of pending) {
      const source = track.sourceVideoId ? (sources.get(track.sourceVideoId) ?? null) : null;
      await this.matchTrack(job, track, ctx, source);
    }

    const review = await this.db
      .select({ id: jobTracks.id })
      .from(jobTracks)
      .where(
        and(
          eq(jobTracks.jobId, job.id),
          eq(jobTracks.status, 'needs_review'),
          eq(jobTracks.included, true),
        ),
      )
      .limit(1);
    return review.length > 0;
  }

  private async matchTrack(
    job: JobRow,
    track: TrackRow,
    ctx: MatchContext,
    sourceVideo: VideoDetails | null,
  ): Promise<void> {
    const result = await this.engine.match(
      {
        artist: track.artist,
        artistAliases: track.artistAliases,
        title: track.title ?? track.rawText,
        titleAliases: track.titleAliases,
        version: track.version,
        sourceVideo,
      },
      ctx,
    );

    const saved = await this.db.transaction(async (tx) => {
      const rows =
        result.candidates.length === 0
          ? []
          : await tx
              .insert(trackCandidates)
              .values(
                result.candidates.map((c, i) => ({
                  jobTrackId: track.id,
                  provider: 'youtube' as const,
                  externalId: c.videoId,
                  title: c.title,
                  artist: c.channel,
                  durationMs: c.durationMs,
                  score: c.score,
                  decidedBy: i === result.selected ? result.decidedBy : null,
                })),
              )
              .returning();
      const chosenId =
        result.selected === null ? null : result.candidates[result.selected]!.videoId;
      const selected = rows.find((r) => r.externalId === chosenId) ?? null;
      const [row] = await tx
        .update(jobTracks)
        .set({
          status: result.status,
          selectedCandidateId: selected?.id ?? null,
          canonicalTrackId: result.canonicalTrackId,
          matchSource: result.candidates.length > 0 ? result.source : null,
        })
        .where(eq(jobTracks.id, track.id))
        .returning();
      return { track: row!, selected };
    });
    await this.events.publish(job.id, {
      type: 'track',
      track: toJobTrack(saved.track, saved.selected, {
        releaseGroupMbid: await releaseGroupOf(this.db, result.canonicalTrackId),
      }),
    });
  }

  private async recordClaudeCall(
    job: JobRow,
    purpose: 'parse_text' | 'parse_image' | 'judge',
    call: LlmCallRecord,
  ): Promise<void> {
    await this.db.insert(llmCalls).values({
      jobId: job.id,
      userId: job.userId,
      purpose,
      model: call.model,
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      costUsd: call.costUsd.toFixed(6),
      latencyMs: call.latencyMs,
      cacheLayer: call.cacheLayer ?? 'none',
    });
    await this.budget.add(call.costUsd);
  }

  /**
   * Called once BullMQ gives up on a job (attempts used up, or a JobFailure). Marks it failed,
   * drops a screenshot job's images (no attempt will read them again), and, for failures on our
   * side, gives the quota back exactly once (quota_refunded).
   */
  async fail(jobId: string, err: Error): Promise<void> {
    const failure = err instanceof JobFailure ? err : null;
    const message = failure?.message ?? '處理時發生錯誤，已重試多次仍失敗';
    const refund = failure ? failure.refund : true;

    const refunded = await this.db.transaction(async (tx) => {
      const [job] = await tx
        .update(conversionJobs)
        .set({ status: 'failed', error: message })
        .where(eq(conversionJobs.id, jobId))
        .returning();
      if (job?.sourceType === 'screenshot') {
        await tx
          .update(conversionJobs)
          .set({ sourcePayload: withoutImageData(job.sourcePayload as ScreenshotPayload) })
          .where(eq(conversionJobs.id, jobId));
      }
      if (job) {
        this.metrics?.jobsFinished.inc({ status: 'failed' });
        this.metrics?.jobSeconds.observe(
          { status: 'failed' },
          (Date.now() - job.createdAt.getTime()) / 1000,
        );
      }
      if (!job || !refund) return false;
      // Conditional flip: of two concurrent fail() calls only one gets a row back
      const flipped = await tx
        .update(conversionJobs)
        .set({ quotaRefunded: true })
        .where(and(eq(conversionJobs.id, jobId), eq(conversionJobs.quotaRefunded, false)))
        .returning({ id: conversionJobs.id });
      if (flipped.length === 0) return false;
      await tx
        .update(usageCounters)
        .set({ jobsUsed: sql`greatest(${usageCounters.jobsUsed} - 1, 0)` })
        .where(
          and(
            eq(usageCounters.userId, job.userId),
            eq(usageCounters.period, quotaPeriod(job.createdAt).period),
          ),
        );
      return true;
    });
    this.logger.warn(
      {
        jobId,
        code: failure?.code,
        refunded,
        err: err.message,
        // The upstream error behind a JobFailure (Anthropic 400, YouTube 403...) for debugging
        cause: failure?.cause instanceof Error ? failure.cause.message : undefined,
      },
      'conversion job failed',
    );
    await this.events.publish(jobId, { type: 'status', status: 'failed', error: message });
  }

  /** The job waits for the YouTube quota to reset; the page shows when it will continue */
  async waitForQuota(jobId: string, until: number): Promise<void> {
    this.logger.log({ jobId, until: new Date(until).toISOString() }, 'waiting for YouTube quota');
    await this.events.publish(jobId, {
      type: 'waiting',
      reason: 'youtube_quota',
      until: new Date(until).toISOString(),
    });
  }

  private async setStatus(jobId: string, status: JobStatus): Promise<void> {
    await this.db.update(conversionJobs).set({ status }).where(eq(conversionJobs.id, jobId));
    await this.events.publish(jobId, { type: 'status', status, error: null });
  }

  private async isAdmin(userId: string): Promise<boolean> {
    const user = await this.db.query.users.findFirst({ where: eq(users.id, userId) });
    return user?.role === 'admin';
  }
}
