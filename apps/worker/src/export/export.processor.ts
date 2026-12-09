import { Inject, Injectable, Logger } from '@nestjs/common';
import type { PlaylistPrivacy } from '@trackport/contracts';
import {
  and,
  asc,
  conversionJobs,
  eq,
  jobTracks,
  trackCandidates,
  type Database,
} from '@trackport/db';
import {
  PLAYLIST_COSTS,
  PlaylistGone,
  playlistUrl,
  YOUTUBE_PLAYLISTS,
  type PlaylistClient,
  type PlaylistClientFactory,
} from '../adapters/youtube-playlists.js';
import { DB } from '../config.js';
import { failures, JobFailure, QuotaExhausted } from '../errors.js';
import { JobEventsService } from '../job-events.service.js';
import { YOUTUBE_QUOTA } from '../matching/quota-budget.js';
import type { QuotaBudget } from '../matching/matching-engine.js';

export interface ExportJobData {
  jobId: string;
  title: string;
  privacy: PlaylistPrivacy;
}

type JobRow = typeof conversionJobs.$inferSelect;

interface Progress {
  added: number;
  total: number;
  unavailable: number;
}

/**
 * Exports a job's matched videos to a YouTube playlist. Safe to retry at any point:
 * - the playlist id is saved as soon as it exists, and a playlist created by an attempt whose
 *   response was lost is found again by the job id in its description;
 * - every attempt lists what the playlist already has and adds only the rest, so a retry after
 *   a crash between two inserts never adds a song twice.
 * Each call is charged to the shared YouTube budget first; when it runs out the job waits for
 * the reset like a conversion does.
 */
@Injectable()
export class ExportProcessor {
  private readonly logger = new Logger(ExportProcessor.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(JobEventsService) private readonly events: JobEventsService,
    @Inject(YOUTUBE_QUOTA) private readonly quota: QuotaBudget,
    @Inject(YOUTUBE_PLAYLISTS) private readonly playlists: PlaylistClientFactory | null,
  ) {}

  async process(data: ExportJobData): Promise<void> {
    const job = await this.db.query.conversionJobs.findFirst({
      where: eq(conversionJobs.id, data.jobId),
    });
    if (job?.status !== 'exporting') return;
    if (!this.playlists) throw failures.exportUnavailable('YouTube export is not configured');
    const client = this.playlists(job.userId);

    const videos = await this.selectedVideos(job.id);
    const { playlistId, existing } = await this.openPlaylist(job, data, client);
    const url = playlistUrl(playlistId);
    const progress: Progress = {
      added: videos.filter((v) => existing.has(v)).length,
      total: videos.length,
      unavailable: 0,
    };
    await this.publish(job.id, 'running', progress, url);

    for (const videoId of videos) {
      if (existing.has(videoId)) continue;
      await this.charge(PLAYLIST_COSTS.add);
      const result = await this.call(() => client.add(playlistId, videoId));
      if (result === 'added') {
        existing.add(videoId);
        progress.added++;
      } else {
        progress.unavailable++;
      }
      await this.publish(job.id, 'running', progress, url);
    }

    await this.db
      .update(conversionJobs)
      .set({ status: 'done', exportedAt: new Date(), exportError: null })
      .where(and(eq(conversionJobs.id, job.id), eq(conversionJobs.status, 'exporting')));
    await this.publish(job.id, 'done', progress, url);
    await this.events.publish(job.id, { type: 'status', status: 'done', error: null });
  }

  /** Once BullMQ gives up: the job goes back to done (its tracks are fine) with the reason */
  async fail(jobId: string, err: Error): Promise<void> {
    const failure = err instanceof JobFailure ? err : null;
    const message = failure?.message ?? 'YouTube 匯出失敗，已重試多次，請稍後再試';
    const [job] = await this.db
      .update(conversionJobs)
      .set({ status: 'done', exportError: message })
      .where(and(eq(conversionJobs.id, jobId), eq(conversionJobs.status, 'exporting')))
      .returning();
    this.logger.warn(
      {
        jobId,
        code: failure?.code,
        err: err.message,
        cause: failure?.cause instanceof Error ? failure.cause.message : undefined,
      },
      'export failed',
    );
    if (!job) return;
    await this.events.publish(jobId, {
      type: 'export',
      state: 'failed',
      added: 0,
      total: 0,
      unavailable: 0,
      playlistUrl: job.targetPlaylistId ? playlistUrl(job.targetPlaylistId) : null,
      error: message,
      reauthorize: failure?.code === 'youtube_reauthorize',
    });
    await this.events.publish(jobId, { type: 'status', status: 'done', error: null });
  }

  async waitForQuota(jobId: string, until: number): Promise<void> {
    this.logger.log({ jobId, until: new Date(until).toISOString() }, 'export waits for quota');
    await this.events.publish(jobId, {
      type: 'waiting',
      reason: 'youtube_quota',
      until: new Date(until).toISOString(),
    });
  }

  /** The playlist to add to and what it already contains */
  private async openPlaylist(job: JobRow, data: ExportJobData, client: PlaylistClient) {
    if (job.targetPlaylistId) {
      await this.charge(PLAYLIST_COSTS.list);
      try {
        const existing = await this.call(() => client.videoIds(job.targetPlaylistId!));
        return { playlistId: job.targetPlaylistId, existing };
      } catch (err) {
        if (!(err instanceof PlaylistGone)) throw err;
        // Deleted on YouTube since the last export: start a new one
      }
    }
    const marker = `TrackPort job ${job.id}`;
    await this.charge(PLAYLIST_COSTS.list);
    let playlistId = await this.call(() => client.findByMarker(marker));
    if (!playlistId) {
      await this.charge(PLAYLIST_COSTS.create);
      playlistId = await this.call(() =>
        client.create(data.title, `由 TrackPort 建立（${marker}）`, data.privacy),
      );
    }
    // Saved before adding anything, so no later failure can lose track of the playlist
    await this.db
      .update(conversionJobs)
      .set({ targetPlaylistId: playlistId })
      .where(eq(conversionJobs.id, job.id));
    await this.charge(PLAYLIST_COSTS.list);
    const existing = await this.call(() => client.videoIds(playlistId!));
    return { playlistId, existing };
  }

  /** Matched tracks in playlist order; a video listed twice is added once */
  private async selectedVideos(jobId: string): Promise<string[]> {
    const rows = await this.db
      .select({ videoId: trackCandidates.externalId })
      .from(jobTracks)
      .innerJoin(trackCandidates, eq(trackCandidates.id, jobTracks.selectedCandidateId))
      .where(
        and(
          eq(jobTracks.jobId, jobId),
          eq(jobTracks.status, 'matched'),
          eq(trackCandidates.provider, 'youtube'),
        ),
      )
      .orderBy(asc(jobTracks.position));
    return [...new Set(rows.map((r) => r.videoId))];
  }

  private async charge(units: number): Promise<void> {
    if (!(await this.quota.charge({ units }))) throw new QuotaExhausted('youtube');
  }

  /** YouTube said the quota is gone even though our count disagrees: trust YouTube */
  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof QuotaExhausted) await this.quota.markExhausted();
      throw err;
    }
  }

  private async publish(
    jobId: string,
    state: 'running' | 'done',
    p: Progress,
    url: string,
  ): Promise<void> {
    await this.events.publish(jobId, {
      type: 'export',
      state,
      ...p,
      playlistUrl: url,
      error: null,
      reauthorize: false,
    });
  }
}
