import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ExportTarget, PlaylistPrivacy } from '@trackport/contracts';
import {
  and,
  asc,
  conversionJobs,
  eq,
  jobTracks,
  playlistExports,
  trackCandidates,
  type Database,
} from '@trackport/db';
import {
  SPOTIFY_CLIENTS,
  spotifyPlaylistUrl,
  type SpotifyClientFactory,
} from '../adapters/spotify.adapter.js';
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
import type { QuotaBudget } from '../matching/matching-engine.js';
import { YOUTUBE_QUOTA } from '../matching/quota-budget.js';
import { SpotifyResolver } from './spotify-resolver.js';

export interface ExportJobData {
  jobId: string;
  target: ExportTarget;
  title: string;
  privacy: PlaylistPrivacy;
}

type JobRow = typeof conversionJobs.$inferSelect;

interface Progress {
  added: number;
  total: number;
  unavailable: number;
}

/** What differs between platforms; the retry-safe export procedure is shared */
interface Target {
  client: PlaylistClient;
  /** Item ids to put in the playlist, in order, each once; `missing` songs have none */
  items(): Promise<{ ids: string[]; missing: number }>;
  url(playlistId: string): string;
  /** Charged before each call; YouTube's daily units, nothing for Spotify */
  charge(kind: keyof typeof PLAYLIST_COSTS): Promise<void>;
}

/** Shown when BullMQ gives up without a specific reason */
const GENERIC_FAILURE: Record<ExportTarget, string> = {
  youtube: 'YouTube 匯出失敗，已重試多次，請稍後再試',
  spotify: 'Spotify 匯出失敗，已重試多次，請稍後再試',
};

/**
 * Exports a job's matched songs to a YouTube or Spotify playlist. Safe to retry at any point:
 * - the playlist id is saved (playlist_exports) as soon as it exists, and a playlist created
 *   by an attempt whose response was lost is found again by the job id in its description;
 * - every attempt lists what the playlist already has and adds only the rest, so a retry after
 *   a crash between two inserts never adds a song twice.
 * A used-up YouTube budget or a Spotify 429 parks the job until it may continue.
 */
@Injectable()
export class ExportProcessor {
  private readonly logger = new Logger(ExportProcessor.name);
  private readonly spotifyResolver: SpotifyResolver;

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(JobEventsService) private readonly events: JobEventsService,
    @Inject(YOUTUBE_QUOTA) private readonly quota: QuotaBudget,
    @Inject(YOUTUBE_PLAYLISTS) private readonly youtube: PlaylistClientFactory | null,
    @Inject(SPOTIFY_CLIENTS) private readonly spotify: SpotifyClientFactory | null,
  ) {
    this.spotifyResolver = new SpotifyResolver(db);
  }

  async process(data: ExportJobData): Promise<void> {
    const job = await this.db.query.conversionJobs.findFirst({
      where: eq(conversionJobs.id, data.jobId),
    });
    if (job?.status !== 'exporting') return;
    const target = this.target(job, data.target);

    const { ids, missing } = await target.items();
    const { playlistId, existing } = await this.openPlaylist(job, data, target);
    const url = target.url(playlistId);
    const progress: Progress = {
      added: ids.filter((id) => existing.has(id)).length,
      total: ids.length + missing,
      unavailable: missing,
    };
    await this.publish(job.id, data.target, 'running', progress, url);

    for (const id of ids) {
      if (existing.has(id)) continue;
      await target.charge('add');
      const result = await this.call(() => target.client.add(playlistId, id));
      if (result === 'added') {
        existing.add(id);
        progress.added++;
      } else {
        progress.unavailable++;
      }
      await this.publish(job.id, data.target, 'running', progress, url);
    }

    await this.saveExport(job.id, data.target, { exportedAt: new Date(), error: null });
    await this.db
      .update(conversionJobs)
      .set({ status: 'done' })
      .where(and(eq(conversionJobs.id, job.id), eq(conversionJobs.status, 'exporting')));
    await this.publish(job.id, data.target, 'done', progress, url);
    await this.events.publish(job.id, { type: 'status', status: 'done', error: null });
  }

  /** Once BullMQ gives up: the job goes back to done (its tracks are fine) with the reason */
  async fail(jobId: string, err: Error, data?: ExportJobData): Promise<void> {
    const target = data?.target ?? 'youtube';
    const failure = err instanceof JobFailure ? err : null;
    const message = failure?.message ?? GENERIC_FAILURE[target];
    const [job] = await this.db
      .update(conversionJobs)
      .set({ status: 'done' })
      .where(and(eq(conversionJobs.id, jobId), eq(conversionJobs.status, 'exporting')))
      .returning();
    this.logger.warn(
      {
        jobId,
        target,
        code: failure?.code,
        err: err.message,
        cause: failure?.cause instanceof Error ? failure.cause.message : undefined,
      },
      'export failed',
    );
    if (!job) return;
    const saved = await this.saveExport(jobId, target, { error: message });
    await this.events.publish(jobId, {
      type: 'export',
      target,
      state: 'failed',
      added: 0,
      total: 0,
      unavailable: 0,
      playlistUrl: saved?.playlistId ? this.urlFor(target, saved.playlistId) : null,
      error: message,
      reauthorize: ['youtube_reauthorize', 'spotify_reauthorize'].includes(failure?.code ?? ''),
    });
    await this.events.publish(jobId, { type: 'status', status: 'done', error: null });
  }

  async waitForQuota(
    jobId: string,
    until: number,
    service: QuotaExhausted['service'],
  ): Promise<void> {
    this.logger.log({ jobId, service, until: new Date(until).toISOString() }, 'export waits');
    await this.events.publish(jobId, {
      type: 'waiting',
      reason: service === 'spotify' ? 'spotify_rate_limit' : 'youtube_quota',
      until: new Date(until).toISOString(),
    });
  }

  private target(job: JobRow, platform: ExportTarget): Target {
    if (platform === 'spotify') {
      if (!this.spotify) throw failures.exportUnavailable('Spotify export is not configured');
      const client = this.spotify(job.userId);
      return {
        client,
        items: () => this.spotifyResolver.resolve(job.id, client),
        url: spotifyPlaylistUrl,
        charge: async () => undefined,
      };
    }
    if (!this.youtube) throw failures.exportUnavailable('YouTube export is not configured');
    return {
      client: this.youtube(job.userId),
      items: async () => ({ ids: await this.selectedVideos(job.id), missing: 0 }),
      url: playlistUrl,
      charge: async (kind) => {
        if (!(await this.quota.charge({ units: PLAYLIST_COSTS[kind] }))) {
          throw new QuotaExhausted('youtube');
        }
      },
    };
  }

  private urlFor(platform: ExportTarget, playlistId: string) {
    return platform === 'spotify' ? spotifyPlaylistUrl(playlistId) : playlistUrl(playlistId);
  }

  /** The playlist to add to and what it already contains */
  private async openPlaylist(job: JobRow, data: ExportJobData, target: Target) {
    const saved = await this.db.query.playlistExports.findFirst({
      where: and(eq(playlistExports.jobId, job.id), eq(playlistExports.platform, data.target)),
    });
    if (saved?.playlistId) {
      await target.charge('list');
      try {
        const existing = await this.call(() => target.client.videoIds(saved.playlistId!));
        return { playlistId: saved.playlistId, existing };
      } catch (err) {
        if (!(err instanceof PlaylistGone)) throw err;
        // Deleted by the user since the last export: start a new one
      }
    }
    const marker = `TrackPort job ${job.id}`;
    await target.charge('list');
    let playlistId = await this.call(() => target.client.findByMarker(marker));
    if (!playlistId) {
      await target.charge('create');
      playlistId = await this.call(() =>
        target.client.create(data.title, `由 TrackPort 建立（${marker}）`, data.privacy),
      );
    }
    // Saved before adding anything, so no later failure can lose track of the playlist
    await this.saveExport(job.id, data.target, { playlistId });
    await target.charge('list');
    const existing = await this.call(() => target.client.videoIds(playlistId!));
    return { playlistId, existing };
  }

  private async saveExport(
    jobId: string,
    platform: ExportTarget,
    values: Partial<{ playlistId: string; exportedAt: Date; error: string | null }>,
  ) {
    const [row] = await this.db
      .insert(playlistExports)
      .values({ jobId, platform, ...values })
      .onConflictDoUpdate({
        target: [playlistExports.jobId, playlistExports.platform],
        set: values,
      })
      .returning();
    return row;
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

  /** YouTube said the quota is gone even though our count disagrees: trust YouTube */
  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof QuotaExhausted && err.service === 'youtube') {
        await this.quota.markExhausted();
      }
      throw err;
    }
  }

  private async publish(
    jobId: string,
    target: ExportTarget,
    state: 'running' | 'done',
    p: Progress,
    url: string,
  ): Promise<void> {
    await this.events.publish(jobId, {
      type: 'export',
      target,
      ...p,
      state,
      playlistUrl: url,
      error: null,
      reauthorize: false,
    });
  }
}
