import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import {
  quotaPeriod,
  type ApiErrorBody,
  type CreateJobRequest,
  type CreateJobResponse,
  type JobResponse,
} from '@trackport/contracts';
import { conversionJobs, users, type Database } from '@trackport/db';
import { BudgetService, ConversionQueue, loadJobTracks } from '@trackport/worker';
import { and, eq } from 'drizzle-orm';
import { DB } from '../infra/tokens.js';
import { QuotaService } from './quota.service.js';

type JobRow = typeof conversionJobs.$inferSelect;

const apiError = (status: HttpStatus, body: ApiErrorBody) => new HttpException(body, status);

@Injectable()
export class JobsService {
  private readonly logger = new Logger(JobsService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(QuotaService) private readonly quota: QuotaService,
    @Inject(BudgetService) private readonly budget: BudgetService,
    @Inject(ConversionQueue) private readonly queue: ConversionQueue,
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
            sourcePayload: { text: body.text },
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

  async view(job: JobRow): Promise<JobResponse> {
    return {
      id: job.id,
      status: job.status,
      sourceType: job.sourceType,
      targetPlatform: job.targetPlatform,
      error: job.error,
      createdAt: job.createdAt.toISOString(),
      tracks: await loadJobTracks(this.db, job.id),
    };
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
