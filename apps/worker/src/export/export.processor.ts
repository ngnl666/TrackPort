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
  sql,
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
  type PlaylistEntry,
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
  /** What this sync changed: songs put in, taken out, moved into place */
  inserted: number;
  removed: number;
  moved: number;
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
 * Indexes (into `ranks`) of a longest increasing run: the songs already in the right order
 * relative to each other. They stay where they are and everything else moves around them,
 * which takes the fewest moves (each one costs 50 YouTube units)
 */
export function steadyIndexes(ranks: number[]): Set<number> {
  const tails: number[] = []; // tails[k]: index ending the best run of length k + 1
  const prev: number[] = new Array<number>(ranks.length).fill(-1);
  ranks.forEach((rank, i) => {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ranks[tails[mid]!]! < rank) lo = mid + 1;
      else hi = mid;
    }
    prev[i] = lo > 0 ? tails[lo - 1]! : -1;
    tails[lo] = i;
  });
  const out = new Set<number>();
  for (let i = tails.at(-1) ?? -1; i !== -1; i = prev[i]!) out.add(i);
  return out;
}

/**
 * Syncs a job's ticked, matched songs to a YouTube or Spotify playlist: adds what is missing,
 * removes what TrackPort put there that is no longer ticked (songs added by hand stay), and
 * puts everything in the job's order with as few moves as it can. Safe to retry at any point:
 * - the playlist id is saved (playlist_exports) as soon as it exists, and a playlist created
 *   by an attempt whose response was lost is found again by the job id in its description;
 * - every attempt reads the playlist first and works from what is actually there, so a retry
 *   after a crash never adds a song twice or moves the wrong one;
 * - a song is recorded as TrackPort's before it is added, so a later sync can remove it.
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
    const opened = await this.openPlaylist(job, data, target);
    const { playlistId } = opened;
    const url = target.url(playlistId);
    const wanted = new Set(ids);
    const progress: Progress = {
      added: 0,
      total: ids.length + missing.length,
      unavailable: missing.length,
      missing: [...missing],
      inserted: 0,
      removed: 0,
      moved: 0,
    };
    // Exported before TrackPort kept track: everything in the playlist counts as its own
    let managed = opened.managed;
    if (!managed) {
      managed = opened.entries.map((e) => e.id);
      await this.saveExport(job.id, data.target, { managedItems: managed });
    }
    const ours = new Set(managed);

    // 1. Take out what should not be there: unticked songs TrackPort added, and second copies
    let list = opened.entries;
    const seen = new Set<string>();
    const extra = list.flatMap((entry, at) => {
      const surplus = wanted.has(entry.id) ? seen.has(entry.id) : ours.has(entry.id);
      seen.add(entry.id);
      return surplus ? [{ entry, at }] : [];
    });
    if (extra.length > 0) {
      await this.publish(job.id, data.target, 'running', progress, url);
      // From the end, so the earlier indexes stay valid
      for (const { entry, at } of extra.reverse()) {
        await target.charge('remove');
        await this.call(() => target.client.remove(playlistId, entry, at));
        if (!wanted.has(entry.id)) progress.removed++;
      }
      // Read again: Spotify removes every copy of a track, not just the one asked for
      await target.charge('list');
      list = await this.call(() => target.client.items(playlistId));
    }
    progress.added = ids.filter((id) => list.some((e) => e.id === id)).length;
    await this.publish(job.id, data.target, 'running', progress, url);

    // 2. Walk the job's order: each song goes right after the one before it. Songs already in
    // the right relative order stay put; the others move, and missing ones are inserted
    const rank = new Map(ids.map((id, i) => [id, i]));
    const ranked = list.flatMap((e, at) => (rank.has(e.id) ? [{ id: e.id, at }] : []));
    const steady = new Set(
      [...steadyIndexes(ranked.map((r) => rank.get(r.id)!))].map((i) => ranked[i]!.id),
    );
    let anchor = -1; // where the previous song of the job sits
    for (const id of ids) {
      const to = anchor + 1;
      const from = list.findIndex((e) => e.id === id);
      if (from === -1) {
        await target.charge('add');
        // Recorded first: if the response is lost, the next sync still knows it is ours
        await this.remember(job.id, data.target, id);
        const result = await this.call(() =>
          target.client.add(playlistId, id, to < list.length ? to : null),
        );
        if (result === 'added') {
          list.splice(to, 0, { itemId: '', id });
          anchor = to;
          progress.added++;
          progress.inserted++;
        } else {
          progress.unavailable++;
          progress.missing.push(...(positionsOf.get(id) ?? []));
        }
      } else if (steady.has(id) || from === to) {
        anchor = from;
      } else {
        const final = from < to ? to - 1 : to;
        const [entry] = list.splice(from, 1) as [PlaylistEntry];
        await target.charge('move');
        await this.call(() => target.client.move(playlistId, entry, from, final));
        list.splice(final, 0, entry);
        anchor = final;
        progress.moved++;
      }
      await this.publish(job.id, data.target, 'running', progress, url);
    }

    progress.missing.sort((a, b) => a - b);
    await this.saveExport(job.id, data.target, {
      exportedAt: new Date(),
      error: null,
      missing: progress.missing,
      // What TrackPort put there and is still there
      managedItems: ids.filter((id) => list.some((e) => e.id === id)),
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
      inserted: 0,
      removed: 0,
      moved: 0,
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

  /**
   * The playlist to sync, what it holds now, and which songs in it TrackPort put there (null:
   * exported before that was recorded)
   */
  private async openPlaylist(
    job: JobRow,
    data: ExportJobData,
    target: Target,
  ): Promise<{ playlistId: string; entries: PlaylistEntry[]; managed: string[] | null }> {
    const saved = await this.db.query.playlistExports.findFirst({
      where: and(eq(playlistExports.jobId, job.id), eq(playlistExports.platform, data.target)),
    });
    if (saved?.playlistId) {
      await target.charge('list');
      try {
        const entries = await this.call(() => target.client.items(saved.playlistId!));
        return { playlistId: saved.playlistId, entries, managed: saved.managedItems };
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
    // Saved before adding anything, so no later failure can lose track of the playlist. A new
    // playlist (or one found by its marker) holds only what TrackPort put there
    await this.saveExport(job.id, data.target, { playlistId, managedItems: null });
    await target.charge('list');
    const entries = await this.call(() => target.client.items(playlistId!));
    return { playlistId, entries, managed: null };
  }

  private async saveExport(
    jobId: string,
    platform: ExportTarget,
    values: Partial<{
      playlistId: string;
      exportedAt: Date;
      error: string | null;
      missing: number[];
      managedItems: string[] | null;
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
  /** Marks a song as TrackPort's in this playlist, before it is added */
  private async remember(jobId: string, platform: ExportTarget, id: string) {
    await this.db
      .update(playlistExports)
      .set({
        managedItems: sql`array_append(coalesce(${playlistExports.managedItems}, '{}'), ${id})`,
      })
      .where(and(eq(playlistExports.jobId, jobId), eq(playlistExports.platform, platform)));
  }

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
