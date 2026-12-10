import {
  parseVideoId,
  type JobStatus,
  type ReviewTrack,
  type ReviewTrackRequest,
  type ReviewTrackResponse,
} from '@trackport/contracts';
import {
  and,
  asc,
  canonicalTracks,
  conversionJobs,
  desc,
  eq,
  jobTracks,
  sql,
  trackCandidates,
  type Database,
} from '@trackport/db';
import { youtubeUrl, type YouTubeClient } from '../adapters/youtube.adapter.js';
import { JobFailure, QuotaExhausted } from '../errors.js';
import { playlistOrder, toJobTrack } from '../job-view.js';
import type { MappingStore } from '../matching/mapping-store.js';
import type { QuotaBudget } from '../matching/matching-engine.js';
import { aliasKey } from '../matching/normalize.js';
import { scoreCandidate } from '../matching/score.js';

type JobRow = typeof conversionJobs.$inferSelect;
type TrackRow = typeof jobTracks.$inferSelect;
type CandidateRow = typeof trackCandidates.$inferSelect;

/**
 * Users who must pick the same video before it replaces the shared mapping for everyone.
 * One account alone cannot rewrite the site-wide answer (it only changes its own jobs);
 * an admin's pick counts at once.
 */
export const PROMOTE_VOTES = 2;

/** A refusal the api turns into an HTTP error with this status and body */
export class ReviewError extends Error {
  constructor(
    readonly status: 404 | 409 | 422 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ReviewError';
  }
}

export interface Reviewer {
  userId: string;
  isAdmin: boolean;
}

/** Jobs whose tracks the user may change: the pipeline is not touching them */
const EDITABLE: JobStatus[] = ['reviewing', 'done'];

/**
 * Manual review (spec: 人工確認). Works on any track of a finished job, not only those waiting
 * for review: a wrong rule or Claude pick would otherwise come back from the mapping table on
 * every later job. Every pick is written back (see PROMOTE_VOTES for who it applies to).
 */
export class TrackReviewService {
  constructor(
    private readonly db: Database,
    private readonly mappings: MappingStore,
    private readonly youtube: YouTubeClient | null,
    private readonly quota: QuotaBudget,
  ) {}

  /** Every track in playlist order with its stored candidates, best first */
  async list(jobId: string): Promise<ReviewTrack[]> {
    const rows = await this.db
      .select({
        track: jobTracks,
        selected: trackCandidates,
        releaseGroupMbid: canonicalTracks.releaseGroupMbid,
      })
      .from(jobTracks)
      .leftJoin(trackCandidates, eq(trackCandidates.id, jobTracks.selectedCandidateId))
      .leftJoin(canonicalTracks, eq(canonicalTracks.id, jobTracks.canonicalTrackId))
      .where(eq(jobTracks.jobId, jobId))
      .orderBy(asc(playlistOrder), asc(jobTracks.position));
    const candidates = await this.db
      .select({ candidate: trackCandidates })
      .from(trackCandidates)
      .innerJoin(jobTracks, eq(jobTracks.id, trackCandidates.jobTrackId))
      .where(eq(jobTracks.jobId, jobId))
      .orderBy(desc(trackCandidates.score));
    const byTrack = new Map<string, CandidateRow[]>();
    for (const { candidate } of candidates) {
      byTrack.set(candidate.jobTrackId, [...(byTrack.get(candidate.jobTrackId) ?? []), candidate]);
    }
    return rows.map((r) =>
      this.view(r.track, r.selected, byTrack.get(r.track.id) ?? [], r.releaseGroupMbid),
    );
  }

  async review(
    job: JobRow,
    reviewer: Reviewer,
    trackId: string,
    req: ReviewTrackRequest,
  ): Promise<ReviewTrackResponse> {
    if (!EDITABLE.includes(job.status)) {
      throw new ReviewError(409, 'job_busy', '任務還在處理中，完成後才能修改');
    }
    const track = await this.db.query.jobTracks.findFirst({
      where: and(eq(jobTracks.id, trackId), eq(jobTracks.jobId, job.id)),
    });
    if (!track) throw new ReviewError(404, 'track_not_found', '找不到這首歌');

    if (req.action === 'include') {
      // Only the checkbox: the match stays, so ticking it again restores the song as it was
      await this.db
        .update(jobTracks)
        .set({ included: req.included })
        .where(eq(jobTracks.id, track.id));
    } else if (req.action === 'skip') {
      await this.db.update(jobTracks).set({ status: 'skipped' }).where(eq(jobTracks.id, track.id));
    } else {
      const chosen =
        req.action === 'select'
          ? await this.storedCandidate(track.id, req.candidateId)
          : await this.pastedVideo(track, req.video);
      const canonicalTrackId = await this.writeBack(track, chosen, reviewer);
      await this.db.transaction(async (tx) => {
        await tx
          .update(trackCandidates)
          .set({ decidedBy: 'user' })
          .where(eq(trackCandidates.id, chosen.id));
        await tx
          .update(jobTracks)
          .set({ status: 'matched', selectedCandidateId: chosen.id, canonicalTrackId })
          .where(eq(jobTracks.id, track.id));
      });
    }

    const jobStatus = await this.settle(job);
    const [view] = (await this.list(job.id)).filter((t) => t.id === track.id);
    return { track: view!, jobStatus };
  }

  private async storedCandidate(trackId: string, candidateId: string): Promise<CandidateRow> {
    const found = await this.db.query.trackCandidates.findFirst({
      where: and(eq(trackCandidates.id, candidateId), eq(trackCandidates.jobTrackId, trackId)),
    });
    if (!found) throw new ReviewError(404, 'candidate_not_found', '找不到這個候選影片');
    return found;
  }

  /** Any YouTube video the user pasted: reused if already a candidate, else looked up (1 unit) */
  private async pastedVideo(track: TrackRow, input: string): Promise<CandidateRow> {
    const videoId = parseVideoId(input);
    if (!videoId) throw new ReviewError(422, 'invalid_video', '請貼上 YouTube 影片網址');
    const existing = await this.db.query.trackCandidates.findFirst({
      where: and(eq(trackCandidates.jobTrackId, track.id), eq(trackCandidates.externalId, videoId)),
    });
    if (existing) return existing;

    if (!this.youtube) {
      throw new ReviewError(503, 'youtube_not_configured', '伺服器尚未設定 YOUTUBE_API_KEY');
    }
    if (!(await this.quota.charge({ units: 1 }))) throw quotaRefusal();
    let video;
    try {
      video = await this.youtube.video(videoId);
    } catch (err) {
      if (err instanceof QuotaExhausted) {
        await this.quota.markExhausted();
        throw quotaRefusal();
      }
      if (err instanceof JobFailure) throw new ReviewError(503, err.code, err.message);
      throw err;
    }
    if (!video) {
      throw new ReviewError(422, 'video_not_found', '找不到這支影片，可能已刪除或設為私人');
    }
    // Scored like a search result so the review screen can still show how well it fits
    const { score } = scoreCandidate(
      {
        artist: track.artist,
        artistAliases: track.artistAliases,
        title: track.title ?? track.rawText,
        titleAliases: track.titleAliases,
        version: track.version,
        durationMs: null,
      },
      { ...video, rank: 0 },
    );
    const [row] = await this.db
      .insert(trackCandidates)
      .values({
        jobTrackId: track.id,
        provider: 'youtube',
        externalId: video.videoId,
        title: video.title,
        artist: video.channel,
        durationMs: video.durationMs,
        score,
        decidedBy: 'user',
      })
      .returning();
    return row!;
  }

  /**
   * The pick always becomes this user's own answer for the song. It replaces the shared
   * mapping only for an admin or once PROMOTE_VOTES users agree, so a single account cannot
   * point a popular song at the wrong video for everybody.
   */
  private async writeBack(track: TrackRow, chosen: CandidateRow, reviewer: Reviewer) {
    const title = track.title ?? track.rawText;
    const key = aliasKey(track.artist, title);
    let canonicalTrackId =
      track.canonicalTrackId ?? (await this.mappings.findByAlias(key))?.canonicalTrackId ?? null;
    if (!canonicalTrackId) {
      canonicalTrackId = await this.mappings.upsertCanonical({
        mbid: null,
        isrc: null,
        artist: track.artist ?? '',
        title,
        durationMs: chosen.durationMs,
      });
      await this.mappings.linkAlias(key, canonicalTrackId);
    }
    const votes = await this.mappings.vote(reviewer.userId, canonicalTrackId, chosen.externalId);
    if (reviewer.isAdmin || votes >= PROMOTE_VOTES) {
      await this.mappings.save(
        {
          canonicalTrackId,
          videoId: chosen.externalId,
          title: chosen.title,
          channel: chosen.artist,
          confidence: 1,
          source: 'user',
        },
        [key],
      );
    }
    return canonicalTrackId;
  }

  /**
   * reviewing becomes done once no ticked track waits for review (the export button unlocks),
   * and done goes back to reviewing when such a track is ticked again
   */
  private async settle(job: JobRow): Promise<JobStatus> {
    const [left] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(jobTracks)
      .where(
        and(
          eq(jobTracks.jobId, job.id),
          eq(jobTracks.status, 'needs_review'),
          eq(jobTracks.included, true),
        ),
      );
    const next: JobStatus = (left?.n ?? 0) > 0 ? 'reviewing' : 'done';
    if (next === job.status) return next;
    // Conditional: a concurrent request may have moved it already (or an export started)
    const [moved] = await this.db
      .update(conversionJobs)
      .set({ status: next })
      .where(and(eq(conversionJobs.id, job.id), eq(conversionJobs.status, job.status)))
      .returning({ status: conversionJobs.status });
    return moved?.status ?? next;
  }

  private view(
    track: TrackRow,
    selected: CandidateRow | null,
    candidates: CandidateRow[],
    releaseGroupMbid: string | null,
  ) {
    return {
      ...toJobTrack(track, selected, { releaseGroupMbid }),
      candidates: candidates.map((c) => ({
        id: c.id,
        videoId: c.externalId,
        title: c.title,
        channel: c.artist,
        durationMs: c.durationMs,
        score: c.score,
        url: youtubeUrl(c.externalId),
      })),
    };
  }
}

const quotaRefusal = () =>
  new ReviewError(503, 'youtube_quota', '今日 YouTube 配額已用完，明天再試，或從候選影片中挑選');
