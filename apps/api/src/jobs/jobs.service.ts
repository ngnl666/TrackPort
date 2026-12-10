import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import {
  LIMITS,
  parsePlaylistLink,
  quotaPeriod,
  type ScreenshotMediaType,
  type ApiErrorBody,
  type CreateJobRequest,
  type CreateJobResponse,
  type ExportRequest,
  type ExportResponse,
  type JobResponse,
} from '@trackport/contracts';
import {
  and,
  conversionJobs,
  type Database,
  eq,
  jobTracks,
  playlistExports,
  sql,
  users,
} from '@trackport/db';
import {
  BudgetService,
  ConversionQueue,
  ExportQueue,
  GOOGLE_TOKENS,
  JobEventsService,
  loadJobTracks,
  playlistUrl,
  SPOTIFY_TOKENS,
  spotifyPlaylistUrl,
  type GoogleTokenStore,
  type SpotifyTokenStore,
} from '@trackport/worker';
import { SpotifyOAuthService } from '../auth/spotify-oauth.service.js';
import { UsersService } from '../auth/users.service.js';
import { DB } from '../infra/tokens.js';
import { QuotaService } from './quota.service.js';

type JobRow = typeof conversionJobs.$inferSelect;

const apiError = (status: HttpStatus, body: ApiErrorBody) => new HttpException(body, status);

/** File signatures: the declared type must match the bytes, whatever the browser claimed */
const SIGNATURES: Record<ScreenshotMediaType, (b: Buffer) => boolean> = {
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) => b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
  'image/webp': (b) =>
    b.subarray(0, 4).toString('latin1') === 'RIFF' &&
    b.subarray(8, 12).toString('latin1') === 'WEBP',
};

/**
 * What the worker reads back: the text, the playlist id it will list, or the screenshots with
 * their SHA-256 (the exact-match cache key). The worker drops the image bytes once parsed.
 */
function sourcePayload(body: CreateJobRequest) {
  if (body.sourceType === 'text') return { text: body.text };
  if (body.sourceType === 'screenshot') {
    return {
      images: body.images.map((image, i) => {
        const bytes = Buffer.from(image.data, 'base64');
        if (bytes.length > LIMITS.maxScreenshotBytes || !SIGNATURES[image.mediaType](bytes)) {
          throw apiError(HttpStatus.BAD_REQUEST, {
            code: 'invalid_screenshot',
            message: `第 ${i + 1} 張圖片無法讀取，請改用 PNG 或 JPEG 截圖`,
          });
        }
        return {
          mediaType: image.mediaType,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          data: image.data,
        };
      }),
    };
  }
  const link = parsePlaylistLink(body.url);
  // CreateJobRequest only accepts listable playlist links
  if (!link || !('playlistId' in link)) throw new Error('unreachable: invalid playlist link');
  return { url: body.url, playlistId: link.playlistId };
}

@Injectable()
export class JobsService {
  private readonly logger = new Logger(JobsService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(QuotaService) private readonly quota: QuotaService,
    @Inject(BudgetService) private readonly budget: BudgetService,
    @Inject(ConversionQueue) private readonly queue: ConversionQueue,
    @Inject(ExportQueue) private readonly exports: ExportQueue,
    @Inject(JobEventsService) private readonly events: JobEventsService,
    @Inject(GOOGLE_TOKENS) private readonly tokens: GoogleTokenStore | null,
    @Inject(SPOTIFY_TOKENS) private readonly spotifyTokens: SpotifyTokenStore | null,
    @Inject(UsersService) private readonly users: UsersService,
    @Inject(SpotifyOAuthService) private readonly spotifyAuth: SpotifyOAuthService,
  ) {}

  /**
   * POST /jobs. One transaction: replay an earlier job with the same Idempotency-Key, else
   * charge the quota and insert the job. Enqueue only after commit, so the worker never picks
   * up a job that a rollback erased.
   */
  async create(
    userId: string,
    idempotencyKey: string,
    body: CreateJobRequest,
  ): Promise<{ job: CreateJobResponse; replayed: boolean }> {
    const user = await this.db.query.users.findFirst({ where: eq(users.id, userId) });
    if (!user)
      throw apiError(HttpStatus.UNAUTHORIZED, { code: 'unauthorized', message: '請重新登入' });
    const isAdmin = user.role === 'admin';

    const existing = await this.findByKey(userId, idempotencyKey);
    if (existing) return { job: { jobId: existing.id, status: existing.status }, replayed: true };

    // Check before charging: a job that cannot run should not cost the user a slot
    if (!isAdmin && (await this.budget.isExhausted())) {
      throw apiError(HttpStatus.SERVICE_UNAVAILABLE, {
        code: 'daily_budget_exhausted',
        message: '今日全站 AI 預算已用完，請明天再試',
      });
    }

    // Validated before charging: a screenshot that is not an image never costs a slot
    const payload = sourcePayload(body);
    let job: JobRow;
    try {
      job = await this.db.transaction(async (tx) => {
        const charged = await this.quota.charge(tx, userId, isAdmin ? null : user.jobQuota);
        if (!charged) {
          throw apiError(HttpStatus.TOO_MANY_REQUESTS, {
            code: 'quota_exhausted',
            message: '本月轉換次數已用完',
            resetsAt: quotaPeriod().resetsAt,
          });
        }
        const [row] = await tx
          .insert(conversionJobs)
          .values({
            userId,
            sourceType: body.sourceType,
            sourcePayload: payload,
            targetPlatform: body.targetPlatform,
            idempotencyKey,
          })
          .returning();
        return row!;
      });
    } catch (err) {
      // Two requests with the same key raced past findByKey: the unique index rejected the
      // second insert and its charge rolled back with it, so return the winner's job
      const winner = isUniqueViolation(err) ? await this.findByKey(userId, idempotencyKey) : null;
      if (winner) return { job: { jobId: winner.id, status: winner.status }, replayed: true };
      throw err;
    }

    try {
      await this.queue.enqueue(job.id);
    } catch (err) {
      this.logger.error({ jobId: job.id, err }, 'enqueue failed');
      throw new InternalServerErrorException('任務建立失敗，請稍後再試');
    }
    return { job: { jobId: job.id, status: job.status }, replayed: false };
  }

  /** The job if it belongs to this user (admins see every job), else null */
  async findForUser(jobId: string, userId: string, isAdmin: boolean): Promise<JobRow | null> {
    const job = await this.db.query.conversionJobs.findFirst({
      where: eq(conversionJobs.id, jobId),
    });
    if (!job || (job.userId !== userId && !isAdmin)) return null;
    return job;
  }

  /**
   * GET /jobs/:id. The event cursor is read before the job and its tracks: anything that
   * happens in between is both in the snapshot and replayed after the cursor (applied twice,
   * harmlessly), never in neither.
   */
  async view(jobId: string): Promise<JobResponse> {
    const eventsCursor = await this.events.lastId(jobId);
    const job = await this.db.query.conversionJobs.findFirst({
      where: eq(conversionJobs.id, jobId),
    });
    if (!job) throw new NotFoundException();
    return {
      id: job.id,
      status: job.status,
      sourceType: job.sourceType,
      targetPlatform: job.targetPlatform,
      error: job.error,
      createdAt: job.createdAt.toISOString(),
      tracks: await loadJobTracks(this.db, job.id),
      eventsCursor,
      exports: await this.exportsOf(job.id),
      shareSlug: job.shareSlug,
    };
  }

  /** Each platform's playlist for the job page */
  private async exportsOf(jobId: string): Promise<JobResponse['exports']> {
    const rows = await this.db.query.playlistExports.findMany({
      where: eq(playlistExports.jobId, jobId),
    });
    const one = (platform: 'youtube' | 'spotify') => {
      const row = rows.find((r) => r.platform === platform);
      if (!row) return null;
      const url = platform === 'spotify' ? spotifyPlaylistUrl : playlistUrl;
      return {
        playlistUrl: row.playlistId ? url(row.playlistId) : null,
        exportedAt: row.exportedAt?.toISOString() ?? null,
        error: row.error,
        missing: row.missing,
      };
    };
    return { youtube: one('youtube'), spotify: one('spotify') };
  }

  /**
   * POST /jobs/:id/export. A conditional done -> exporting update lets exactly one of two
   * concurrent requests through; the worker then makes the export itself safe to retry.
   */
  /**
   * The playlist order the user dragged into place. Every track of the job, each once; the
   * export adds songs in this order (a playlist created earlier keeps its order)
   */
  async reorder(job: JobRow, trackIds: string[]): Promise<void> {
    if (job.status !== 'done' && job.status !== 'reviewing') {
      throw apiError(HttpStatus.CONFLICT, {
        code: 'job_busy',
        message: '任務還在處理或匯出中，完成後才能調整順序',
      });
    }
    const existing = await this.db
      .select({ id: jobTracks.id })
      .from(jobTracks)
      .where(eq(jobTracks.jobId, job.id));
    const known = new Set(existing.map((t) => t.id));
    if (
      new Set(trackIds).size !== trackIds.length ||
      trackIds.length !== known.size ||
      !trackIds.every((id) => known.has(id))
    ) {
      throw apiError(HttpStatus.UNPROCESSABLE_ENTITY, {
        code: 'invalid_order',
        message: '順序裡的歌和這個任務不一致，請重新整理頁面',
      });
    }
    await this.db.transaction(async (tx) => {
      for (const [i, id] of trackIds.entries()) {
        await tx.update(jobTracks).set({ playlistOrder: i }).where(eq(jobTracks.id, id));
      }
    });
  }

  async startExport(job: JobRow, userId: string, req: ExportRequest): Promise<ExportResponse> {
    const spotify = req.target === 'spotify';
    if (spotify ? !this.spotifyTokens || !this.spotifyAuth.configured : !this.tokens) {
      throw apiError(HttpStatus.SERVICE_UNAVAILABLE, {
        code: 'export_not_configured',
        message: spotify
          ? '伺服器尚未設定 Spotify 匯出（SPOTIFY_CLIENT_ID）'
          : '伺服器尚未設定 YouTube 匯出（TOKEN_ENCRYPTION_KEY）',
      });
    }
    // Exports go to the owner's own account; an admin viewing the job cannot start one
    if (job.userId !== userId) {
      throw apiError(HttpStatus.FORBIDDEN, {
        code: 'not_owner',
        message: '只有建立這個任務的人可以匯出',
      });
    }
    if (spotify) {
      const user = await this.users.findById(userId);
      if (!user || !this.spotifyAuth.allows(user)) {
        throw apiError(HttpStatus.FORBIDDEN, {
          code: 'spotify_not_allowed',
          message: 'Spotify 匯出只開放給授權名單上的帳號',
        });
      }
      if (!(await this.spotifyTokens!.connected(userId))) {
        throw apiError(HttpStatus.CONFLICT, {
          code: 'spotify_not_connected',
          message: '請先連結 Spotify 帳號',
        });
      }
    } else if (!(await this.tokens!.hasYouTube(userId))) {
      throw apiError(HttpStatus.CONFLICT, {
        code: 'youtube_not_connected',
        message: '請先連結 YouTube 帳號',
      });
    }
    // Unticked tracks are left out of the playlist, so they need no review either
    const counts = await this.db
      .select({ status: jobTracks.status, n: sql<number>`count(*)::int` })
      .from(jobTracks)
      .where(and(eq(jobTracks.jobId, job.id), eq(jobTracks.included, true)))
      .groupBy(jobTracks.status);
    const count = (s: string) => counts.find((c) => c.status === s)?.n ?? 0;
    if (count('needs_review') > 0) {
      throw apiError(HttpStatus.CONFLICT, {
        code: 'review_pending',
        message: `還有 ${count('needs_review')} 首待確認，確認、略過或取消勾選後才能匯出`,
      });
    }
    if (count('matched') === 0) {
      throw apiError(HttpStatus.CONFLICT, {
        code: 'nothing_to_export',
        message: '沒有可以匯出的歌曲',
      });
    }

    const [flipped] = await this.db
      .update(conversionJobs)
      .set({ status: 'exporting' })
      .where(and(eq(conversionJobs.id, job.id), eq(conversionJobs.status, 'done')))
      .returning({ id: conversionJobs.id });
    if (!flipped) {
      throw apiError(HttpStatus.CONFLICT, {
        code: 'job_busy',
        message: '這個任務正在處理或匯出中',
      });
    }
    const eventsCursor = await this.events.publish(job.id, {
      type: 'status',
      status: 'exporting',
      error: null,
    });
    // A new attempt clears the last failure of this platform
    await this.db
      .update(playlistExports)
      .set({ error: null })
      .where(and(eq(playlistExports.jobId, job.id), eq(playlistExports.platform, req.target)));
    try {
      await this.exports.enqueue({
        jobId: job.id,
        target: req.target,
        title: req.title,
        privacy: req.privacy,
      });
    } catch (err) {
      this.logger.error({ jobId: job.id, err }, 'export enqueue failed');
      await this.db
        .update(conversionJobs)
        .set({ status: 'done' })
        .where(eq(conversionJobs.id, job.id));
      await this.events.publish(job.id, { type: 'status', status: 'done', error: null });
      throw new InternalServerErrorException('匯出啟動失敗，請稍後再試');
    }
    return { status: 'exporting', eventsCursor };
  }

  private async findByKey(userId: string, key: string): Promise<JobRow | undefined> {
    return this.db.query.conversionJobs.findFirst({
      where: and(eq(conversionJobs.userId, userId), eq(conversionJobs.idempotencyKey, key)),
    });
  }
}

function isUniqueViolation(err: unknown): boolean {
  // postgres-js surfaces SQLSTATE on .code; Drizzle may wrap it in .cause
  const code = (e: unknown) => (e as { code?: string } | null)?.code;
  return code(err) === '23505' || code((err as { cause?: unknown } | null)?.cause) === '23505';
}
