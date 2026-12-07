import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  type MessageEvent,
  Post,
  Res,
  Sse,
  UseGuards,
} from '@nestjs/common';
import {
  CreateJobRequest,
  IdempotencyKey,
  isTerminalStatus,
  type CreateJobResponse,
  type JobResponse,
} from '@trackport/contracts';
import type { conversionJobs, Database } from '@trackport/db';
import { JobEventsService, jobEventsKey, loadJobTracks, tracksToCsv } from '@trackport/worker';
import type { Response } from 'express';
import type { Redis } from 'ioredis';
import { Observable } from 'rxjs';
import { CurrentSession, SessionGuard } from '../auth/session.guard.js';
import type { Session } from '../auth/session.service.js';
import { DB, REDIS } from '../infra/tokens.js';
import { CurrentJob, JobAccessGuard } from './job-access.guard.js';
import { JobsService } from './jobs.service.js';

type JobRow = typeof conversionJobs.$inferSelect;

/** Stream ids look like 1733550000000-0; anything else restarts from the beginning */
const STREAM_ID = /^\d+-\d+$/;

@Controller('jobs')
@UseGuards(SessionGuard)
export class JobsController {
  constructor(
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(JobEventsService) private readonly events: JobEventsService,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(DB) private readonly db: Database,
  ) {}

  /** 202 + jobId; the work happens in the worker. A replayed key answers with the same job */
  @Post()
  @HttpCode(202)
  async create(
    @CurrentSession() session: Session,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CreateJobResponse> {
    const parsedKey = IdempotencyKey.safeParse(key);
    if (!parsedKey.success) {
      throw new BadRequestException({
        code: 'idempotency_key_required',
        message: '缺少 Idempotency-Key 標頭',
      });
    }
    const parsed = CreateJobRequest.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'invalid_request',
        message: parsed.error.issues[0]?.message ?? '內容格式不正確',
      });
    }
    const { job, replayed } = await this.jobs.create(session.userId, parsedKey.data, parsed.data);
    if (replayed) res.setHeader('Idempotent-Replayed', 'true');
    return job;
  }

  @Get(':id')
  @UseGuards(JobAccessGuard)
  get(@CurrentJob() job: JobRow): Promise<JobResponse> {
    return this.jobs.view(job);
  }

  /**
   * Live progress. The browser connects here directly (not through Vercel). A reconnecting
   * EventSource sends Last-Event-ID and resumes right after the last event it saw.
   */
  @Sse(':id/events')
  @UseGuards(JobAccessGuard)
  stream(
    @CurrentJob() job: JobRow,
    @Headers('last-event-id') lastEventId: string | undefined,
  ): Observable<MessageEvent> {
    const after = lastEventId && STREAM_ID.test(lastEventId) ? lastEventId : '0';
    return new Observable<MessageEvent>((subscriber) => {
      const abort = new AbortController();
      void (async () => {
        // Events expire 24 hours after a job ends; rebuild the final state from Postgres then
        const gone =
          isTerminalStatus(job.status) && !(await this.redis.exists(jobEventsKey(job.id)));
        if (gone) {
          const tracks = await loadJobTracks(this.db, job.id);
          subscriber.next({ type: 'tracks', data: { type: 'tracks', tracks } });
          subscriber.next({
            type: 'status',
            data: { type: 'status', status: job.status, error: job.error },
          });
          return subscriber.complete();
        }
        for await (const { id, event } of this.events.read(job.id, after, abort.signal)) {
          subscriber.next({ id, type: event.type, data: event });
        }
        subscriber.complete();
      })().catch((err: unknown) => subscriber.error(err));
      return () => abort.abort();
    });
  }

  @Get(':id/export/csv')
  @UseGuards(JobAccessGuard)
  async csv(@CurrentJob() job: JobRow, @Res({ passthrough: true }) res: Response): Promise<string> {
    const tracks = await loadJobTracks(this.db, job.id);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="trackport-${job.id.slice(0, 8)}.csv"`,
    );
    return tracksToCsv(tracks);
  }
}
