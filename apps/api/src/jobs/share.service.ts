import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { ApiErrorBody, SharedPlaylist, ShareResponse } from '@trackport/contracts';
import { conversionJobs, type Database, eq, sql } from '@trackport/db';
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
    if (!SHARE_SLUG.test(slug)) return null;
    const job = await this.db.query.conversionJobs.findFirst({
      where: eq(conversionJobs.shareSlug, slug),
    });
    if (!job) return null;
    const tracks = (await loadJobTracks(this.db, job.id)).filter(
      (t) => t.included && t.status === 'matched' && t.youtube,
    );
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

  private ownerOnly(job: JobRow, userId: string) {
    if (job.userId !== userId) {
      throw apiError(HttpStatus.FORBIDDEN, {
        code: 'not_owner',
        message: '只有建立這個任務的人可以分享',
      });
    }
  }
}
