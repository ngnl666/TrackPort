import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type {
  ApiErrorBody,
  CopySharedResponse,
  SharedPlaylist,
  ShareResponse,
} from '@trackport/contracts';
import {
  and,
  conversionJobs,
  type Database,
  eq,
  inArray,
  jobTracks,
  sql,
  trackCandidates,
} from '@trackport/db';
import { loadJobTracks } from '@trackport/worker';
import { DB } from '../infra/tokens.js';

type JobRow = typeof conversionJobs.$inferSelect;

const apiError = (status: HttpStatus, body: ApiErrorBody) => new HttpException(body, status);

/** 12 characters of base64url: 72 random bits, not guessable, short enough to paste */
export const SHARE_SLUG = /^[A-Za-z0-9_-]{12}$/;

/**
 * Public read-only pages (/s/{slug}). The slug, not the job id, is the secret: sharing can be
 * turned off (the slug is dropped) and a new share gets a new link. The page shows the songs
 * and their links only, nothing about the owner
 */
@Injectable()
export class ShareService {
  constructor(@Inject(DB) private readonly db: Database) {}

  /** The same slug on every call until sharing is turned off */
  async share(job: JobRow, userId: string): Promise<ShareResponse> {
    this.ownerOnly(job, userId);
    const fresh = randomBytes(9).toString('base64url');
    const [row] = await this.db
      .update(conversionJobs)
      .set({ shareSlug: sql`coalesce(${conversionJobs.shareSlug}, ${fresh})` })
      .where(eq(conversionJobs.id, job.id))
      .returning({ slug: conversionJobs.shareSlug });
    return { slug: row!.slug! };
  }

  async unshare(job: JobRow, userId: string): Promise<void> {
    this.ownerOnly(job, userId);
    await this.db
      .update(conversionJobs)
      .set({ shareSlug: null })
      .where(eq(conversionJobs.id, job.id));
  }

  /** The ticked, matched songs in playlist order; null when the link is unknown or turned off */
  async playlist(slug: string): Promise<SharedPlaylist | null> {
    const shared = await this.sharedTracks(slug);
    if (!shared) return null;
    const { job, tracks } = shared;
    return {
      slug,
      createdAt: job.createdAt.toISOString(),
      tracks: tracks.map((t) => ({
        id: t.id,
        artist: t.artist,
        title: t.title ?? t.rawText,
        coverUrl: t.coverUrl,
        youtube: t.youtube ? { videoId: t.youtube.videoId, url: t.youtube.url } : null,
        songlinkUrl: t.songlinkUrl,
      })),
    };
  }

  /**
   * "建立我的播放清單" on a shared page: a job of the viewer's own holding the shared songs
   * with the same videos, already done, so it goes straight to export (to the viewer's
   * YouTube or Spotify). Nothing is parsed or searched again, so it costs no Claude or
   * YouTube quota and no monthly job slot. Copying the same link again returns the first copy
   */
  async copy(slug: string, userId: string): Promise<CopySharedResponse> {
    const shared = await this.sharedTracks(slug);
    if (!shared) {
      throw apiError(HttpStatus.NOT_FOUND, {
        code: 'share_not_found',
        message: '這個分享連結不存在或已關閉',
      });
    }
    const idempotencyKey = `share-copy:${slug}`;
    const existing = await this.copyOf(userId, idempotencyKey);
    if (existing) return { jobId: existing };

    const ids = shared.tracks.map((t) => t.id);
    const rows = ids.length
      ? await this.db.select().from(jobTracks).where(inArray(jobTracks.id, ids))
      : [];
    const picks = rows.flatMap((r) => (r.selectedCandidateId ? [r.selectedCandidateId] : []));
    const candidates = picks.length
      ? await this.db.select().from(trackCandidates).where(inArray(trackCandidates.id, picks))
      : [];
    // Playlist order, as the shared page lists them
    const ordered = ids.flatMap((id) => rows.find((r) => r.id === id) ?? []);

    try {
      const jobId = await this.db.transaction(async (tx) => {
        const [job] = await tx
          .insert(conversionJobs)
          .values({
            userId,
            sourceType: 'text',
            sourcePayload: {
              text: ordered.map((r) => r.rawText).join('\n'),
              copiedFrom: slug,
            },
            targetPlatform: shared.job.targetPlatform,
            status: 'done',
            idempotencyKey,
          })
          .returning({ id: conversionJobs.id });
        for (const [position, r] of ordered.entries()) {
          const [track] = await tx
            .insert(jobTracks)
            .values({
              jobId: job!.id,
              position,
              rawText: r.rawText,
              artist: r.artist,
              artistAliases: r.artistAliases,
              title: r.title,
              titleAliases: r.titleAliases,
              version: r.version,
              parseConfidence: r.parseConfidence,
              status: 'matched',
              canonicalTrackId: r.canonicalTrackId,
              matchSource: r.matchSource,
              sourceVideoId: r.sourceVideoId,
            })
            .returning({ id: jobTracks.id });
          const pick = candidates.find((c) => c.id === r.selectedCandidateId);
          if (!pick) continue;
          const { id: _id, jobTrackId: _from, ...fields } = pick;
          const [candidate] = await tx
            .insert(trackCandidates)
            .values({ ...fields, jobTrackId: track!.id })
            .returning({ id: trackCandidates.id });
          await tx
            .update(jobTracks)
            .set({ selectedCandidateId: candidate!.id })
            .where(eq(jobTracks.id, track!.id));
        }
        return job!.id;
      });
      return { jobId };
    } catch (err) {
      // Two clicks raced past copyOf: the unique key kept one copy, return it
      const winner = await this.copyOf(userId, idempotencyKey);
      if (winner) return { jobId: winner };
      throw err;
    }
  }

  private async copyOf(userId: string, idempotencyKey: string) {
    const job = await this.db.query.conversionJobs.findFirst({
      where: and(
        eq(conversionJobs.userId, userId),
        eq(conversionJobs.idempotencyKey, idempotencyKey),
      ),
      columns: { id: true },
    });
    return job?.id ?? null;
  }

  /** The shared job and its ticked, matched songs in playlist order */
  private async sharedTracks(slug: string) {
    if (!SHARE_SLUG.test(slug)) return null;
    const job = await this.db.query.conversionJobs.findFirst({
      where: eq(conversionJobs.shareSlug, slug),
    });
    if (!job) return null;
    const tracks = (await loadJobTracks(this.db, job.id)).filter(
      (t) => t.included && t.status === 'matched' && t.youtube,
    );
    return { job, tracks };
  }

  private ownerOnly(job: JobRow, userId: string) {
    if (job.userId !== userId) {
      throw apiError(HttpStatus.FORBIDDEN, {
        code: 'not_owner',
        message: '只有建立這個任務的人可以分享',
      });
    }
  }
}
