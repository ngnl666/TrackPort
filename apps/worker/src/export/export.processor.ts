import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ExportTarget, PlaylistPrivacy } from '@trackport/contracts';
import {
  and,
  asc,
  conversionJobs,
  eq,
  jobTracks,
  llmCalls,
  playlistExports,
  trackCandidates,
  users,
  type Database,
} from '@trackport/db';
import { playlistOrder } from '../job-view.js';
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
import { METRICS, type Metrics } from '../metrics.js';
import { failures, JobFailure, QuotaExhausted } from '../errors.js';
import { JobEventsService } from '../job-events.service.js';
import type { QuotaBudget } from '../matching/matching-engine.js';
import { YOUTUBE_QUOTA } from '../matching/quota-budget.js';
import { ARBITER, type Arbiter } from '../llm/arbiter.js';
import { BudgetService } from '../budget.service.js';
import { SpotifyResolver, type SpotifyJudge } from './spotify-resolver.js';

/** Below this, Claude's pick is not trusted on its own (same bar as YouTube arbitration) */
const MIN_JUDGE_CONFIDENCE = 0.7;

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
  /** Positions of the songs left out so far */
  missing: number[];
}

interface Items {
  /** Item ids to put in the playlist, in order, each once */
  ids: string[];
  /** The job tracks (positions) each id stands for */
  positionsOf: Map<string, number[]>;
  /** Positions of matched songs with no item on this platform */
  missing: number[];
}

/** What differs between platforms; the retry-safe export procedure is shared */
interface Target {
  client: PlaylistClient;
  items(): Promise<Items>;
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
    @Inject(ARBITER) private readonly arbiter: Arbiter | null,
    @Inject(BudgetService) private readonly budget: BudgetService,
    @Inject(METRICS) private readonly metrics: Metrics | null,
  ) {
    this.spotifyResolver = new SpotifyResolver(db);
  }

  async process(data: ExportJobData): Promise<void> {
    const job = await this.db.query.conversionJobs.findFirst({
      where: eq(conversionJobs.id, data.jobId),
    });
    if (job?.status !== 'exporting') return;
    const target = this.target(job, data.target);

    const { ids, positionsOf, missing } = await target.items();
    const { playlistId, existing } = await this.openPlaylist(job, data, target);
    const url = target.url(playlistId);
    const progress: Progress = {
      added: ids.filter((id) => existing.has(id)).length,
      total: ids.length + missing.length,
      unavailable: missing.length,
      missing: [...missing],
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
        progress.missing.push(...(positionsOf.get(id) ?? []));
      }
      await this.publish(job.id, data.target, 'running', progress, url);
    }

    progress.missing.sort((a, b) => a - b);
    await this.saveExport(job.id, data.target, {
      exportedAt: new Date(),
      error: null,
      missing: progress.missing,
    });
    await this.db
      .update(conversionJobs)
      .set({ status: 'done' })
      .where(and(eq(conversionJobs.id, job.id), eq(conversionJobs.status, 'exporting')));
    await this.publish(job.id, data.target, 'done', progress, url);
    this.metrics?.exportsFinished.inc({ platform: data.target, outcome: 'done' });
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
    this.metrics?.exportsFinished.inc({ platform: target, outcome: 'failed' });
    const saved = await this.saveExport(jobId, target, { error: message });
    await this.events.publish(jobId, {
      type: 'export',
      target,
      state: 'failed',
      added: 0,
      total: 0,
      unavailable: 0,
      missing: saved?.missing ?? [],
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
        items: () => this.spotifyResolver.resolve(job.id, client, this.judgeFor(job)),
        url: spotifyPlaylistUrl,
        charge: async () => undefined,
      };
    }
    if (!this.youtube) throw failures.exportUnavailable('YouTube export is not configured');
    return {
      client: this.youtube(job.userId),
      items: () => this.selectedVideos(job.id),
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
    values: Partial<{
      playlistId: string;
      exportedAt: Date;
      error: string | null;
      missing: number[];
    }>,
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

  /**
   * Claude for the Spotify matches the rule is unsure about, within the daily budget (admins
   * exempt), recorded in llm_calls like every other call
   */
  private judgeFor(job: JobRow): SpotifyJudge | null {
    const arbiter = this.arbiter;
    if (!arbiter) return null;
    return async (track, candidates) => {
      const owner = await this.db.query.users.findFirst({ where: eq(users.id, job.userId) });
      if (owner?.role !== 'admin' && (await this.budget.isExhausted())) return null;
      try {
        const verdict = await arbiter.choose(track, candidates);
        await this.db.insert(llmCalls).values({
          jobId: job.id,
          userId: job.userId,
          purpose: 'judge',
          model: verdict.call.model,
          inputTokens: verdict.call.inputTokens,
          outputTokens: verdict.call.outputTokens,
          costUsd: verdict.call.costUsd.toFixed(6),
          latencyMs: verdict.call.latencyMs,
        });
        await this.budget.add(verdict.call.costUsd);
        return verdict.index !== null && verdict.confidence >= MIN_JUDGE_CONFIDENCE
          ? verdict.index
          : null;
      } catch (err) {
        // Arbitration only improves the match; without it the song is listed as not found
        this.logger.warn({ jobId: job.id, err }, 'Spotify arbitration failed');
        return null;
      }
    };
  }

  /** Ticked, matched tracks in playlist order; a video listed twice is added once */
  private async selectedVideos(jobId: string): Promise<Items> {
    const rows = await this.db
      .select({ videoId: trackCandidates.externalId, position: jobTracks.position })
      .from(jobTracks)
      .innerJoin(trackCandidates, eq(trackCandidates.id, jobTracks.selectedCandidateId))
      .where(
        and(
          eq(jobTracks.jobId, jobId),
          eq(jobTracks.status, 'matched'),
          eq(jobTracks.included, true),
          eq(trackCandidates.provider, 'youtube'),
        ),
      )
      .orderBy(asc(playlistOrder), asc(jobTracks.position));
    const positionsOf = new Map<string, number[]>();
    for (const r of rows)
      positionsOf.set(r.videoId, [...(positionsOf.get(r.videoId) ?? []), r.position]);
    return { ids: [...positionsOf.keys()], positionsOf, missing: [] };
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
