import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpException,
  Inject,
  type MessageEvent,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
  Sse,
  UseGuards,
} from '@nestjs/common';
import {
  CreateJobRequest,
  ExportRequest,
  IdempotencyKey,
  isTerminalStatus,
  ReorderRequest,
  ReviewTrackRequest,
  type CreateJobResponse,
  type ExportResponse,
  type JobResponse,
  type JobTracksResponse,
  type ReviewTrackResponse,
} from '@trackport/contracts';
import type { conversionJobs, Database } from '@trackport/db';
import {
  JobEventsService,
  jobEventsKey,
  loadJobTracks,
  ReviewError,
  tracksToCsv,
  TrackReviewService,
} from '@trackport/worker';
import type { Response } from 'express';
import type { Redis } from 'ioredis';
import { Observable } from 'rxjs';
import { z } from 'zod';
import { CurrentSession, SessionGuard } from '../auth/session.guard.js';
import type { Session } from '../auth/session.service.js';
import { DB, REDIS } from '../infra/tokens.js';
import { CurrentJob, JobAccessGuard } from './job-access.guard.js';
import { JobsService } from './jobs.service.js';

type JobRow = typeof conversionJobs.$inferSelect;

/** Stream ids look like 1733550000000-0; anything else restarts from the beginning */
const STREAM_ID = /^\d+-\d+$/;
const TrackId = z.uuid();

@Controller('jobs')
@UseGuards(SessionGuard)
export class JobsController {
  constructor(
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(JobEventsService) private readonly events: JobEventsService,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(DB) private readonly db: Database,
    @Inject(TrackReviewService) private readonly review: TrackReviewService,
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
    return this.jobs.view(job.id);
  }

  /** Every track with its stored candidates, for the review screen */
  @Get(':id/tracks')
  @UseGuards(JobAccessGuard)
  async tracks(@CurrentJob() job: JobRow): Promise<JobTracksResponse> {
    return { tracks: await this.review.list(job.id) };
  }

  /** Manual review of any track: pick a candidate, give a YouTube URL, or leave it out */
  @Patch(':id/tracks/:trackId')
  @UseGuards(JobAccessGuard)
  async reviewTrack(
    @CurrentSession() session: Session,
    @CurrentJob() job: JobRow,
    @Param('trackId') trackId: string,
    @Body() body: unknown,
  ): Promise<ReviewTrackResponse> {
    if (!TrackId.safeParse(trackId).success) {
      throw new NotFoundException({ code: 'track_not_found', message: '找不到這首歌' });
    }
    const parsed = ReviewTrackRequest.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'invalid_request', message: '內容格式不正確' });
    }
    try {
      return await this.review.review(
        job,
        { userId: session.userId, isAdmin: session.role === 'admin' },
        trackId,
        parsed.data,
      );
    } catch (err) {
      if (err instanceof ReviewError) {
        throw new HttpException({ code: err.code, message: err.message }, err.status);
      }
      throw err;
    }
  }

  /** The playlist order after the user dragged songs around */
  @Put(':id/order')
  @HttpCode(204)
  @UseGuards(JobAccessGuard)
  async reorder(@CurrentJob() job: JobRow, @Body() body: unknown): Promise<void> {
    const parsed = ReorderRequest.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'invalid_request', message: '內容格式不正確' });
    }
    await this.jobs.reorder(job, parsed.data.trackIds);
  }

  /** Starts a YouTube export; progress arrives over SSE after the returned cursor */
  @Post(':id/export')
  @HttpCode(202)
  @UseGuards(JobAccessGuard)
  async export(
    @CurrentSession() session: Session,
    @CurrentJob() job: JobRow,
    @Body() body: unknown,
  ): Promise<ExportResponse> {
    const parsed = ExportRequest.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'invalid_request',
        message: parsed.error.issues[0]?.message ?? '內容格式不正確',
      });
    }
    return this.jobs.startExport(job, session.userId, parsed.data);
  }

  /**
   * Live progress. The browser connects here directly (not through Vercel), with `?after=`
   * the cursor of the snapshot it rendered. A reconnecting EventSource sends Last-Event-ID,
   * which wins, and resumes right after the last event it saw.
   */
  @Sse(':id/events')
  @UseGuards(JobAccessGuard)
  stream(
    @CurrentJob() job: JobRow,
    @Headers('last-event-id') lastEventId: string | undefined,
    @Query('after') afterParam: unknown,
  ): Observable<MessageEvent> {
    const resumeFrom = [lastEventId, afterParam].find(
      (v): v is string => typeof v === 'string' && STREAM_ID.test(v),
    );
    const after = resumeFrom ?? '0';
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
