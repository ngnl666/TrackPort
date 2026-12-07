import { Inject, Injectable, Logger } from '@nestjs/common';
import { quotaPeriod, type JobStatus } from '@trackport/contracts';
import {
  and,
  asc,
  conversionJobs,
  eq,
  jobTracks,
  llmCalls,
  sql,
  trackCandidates,
  usageCounters,
  users,
  type Database,
} from '@trackport/db';
import { BudgetService } from './budget.service.js';
import { DB } from './config.js';
import { failures, JobFailure } from './errors.js';
import { JobEventsService } from './job-events.service.js';
import { toJobTrack } from './job-view.js';
import { TRACK_PARSER, type TrackParser } from './llm/track-parser.js';
import { VIDEO_SEARCH, type VideoSearch } from './youtube/video-search.js';

type JobRow = typeof conversionJobs.$inferSelect;

/**
 * Week 2's thin end-to-end path: parse the pasted text with Claude, take the first YouTube
 * search result for each track, done. Every step saves to Postgres before moving on, and a
 * retried attempt skips what is already saved, so a failure mid-way never repeats a Claude
 * call or a YouTube search that already succeeded.
 */
@Injectable()
export class ConversionProcessor {
  private readonly logger = new Logger(ConversionProcessor.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(TRACK_PARSER) private readonly parser: TrackParser | null,
    @Inject(VIDEO_SEARCH) private readonly search: VideoSearch | null,
    @Inject(BudgetService) private readonly budget: BudgetService,
    @Inject(JobEventsService) private readonly events: JobEventsService,
  ) {}

  async process(jobId: string): Promise<void> {
    const job = await this.db.query.conversionJobs.findFirst({
      where: eq(conversionJobs.id, jobId),
    });
    if (!job || job.status === 'done' || job.status === 'failed') return;

    await this.parse(job);
    await this.match(job);
    await this.setStatus(job.id, 'done');
  }

  private async parse(job: JobRow): Promise<void> {
    const existing = await this.db
      .select({ id: jobTracks.id })
      .from(jobTracks)
      .where(eq(jobTracks.jobId, job.id))
      .limit(1);
    if (existing.length > 0) return; // parsed by an earlier attempt

    await this.setStatus(job.id, 'parsing');
    if (!this.parser) throw failures.parserNotConfigured();
    if (!(await this.isAdmin(job.userId)) && (await this.budget.isExhausted())) {
      throw failures.budgetExhausted();
    }

    const text = (job.sourcePayload as { text: string }).text;
    const { tracks, call } = await this.parser.parseText(text);
    // Record the spend before anything else can fail: the call has been billed either way
    await this.db.insert(llmCalls).values({
      jobId: job.id,
      userId: job.userId,
      purpose: 'parse_text',
      model: call.model,
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      costUsd: call.costUsd.toFixed(6),
      latencyMs: call.latencyMs,
    });
    await this.budget.add(call.costUsd);
    if (tracks.length === 0) throw failures.noTracks();

    const rows = await this.db
      .insert(jobTracks)
      .values(
        tracks.map((t, position) => ({
          jobId: job.id,
          position,
          rawText: t.raw,
          artist: t.artist,
          title: t.title,
          version: t.version,
          parseConfidence: t.confidence,
        })),
      )
      .onConflictDoNothing()
      .returning();
    await this.events.publish(job.id, {
      type: 'tracks',
      tracks: rows.sort((a, b) => a.position - b.position).map((r) => toJobTrack(r, null)),
    });
  }

  private async match(job: JobRow): Promise<void> {
    await this.setStatus(job.id, 'matching');
    const pending = await this.db
      .select()
      .from(jobTracks)
      .where(and(eq(jobTracks.jobId, job.id), eq(jobTracks.status, 'pending')))
      .orderBy(asc(jobTracks.position));
    if (pending.length > 0 && !this.search) throw failures.youtubeNotConfigured();

    for (const track of pending) {
      const query = [track.artist, track.title, track.version].filter(Boolean).join(' ');
      const hit = await this.search!.first(query || track.rawText);

      const updated = await this.db.transaction(async (tx) => {
        if (!hit) {
          const [row] = await tx
            .update(jobTracks)
            .set({ status: 'failed' })
            .where(eq(jobTracks.id, track.id))
            .returning();
          return { track: row!, candidate: null };
        }
        const [candidate] = await tx
          .insert(trackCandidates)
          .values({
            jobTrackId: track.id,
            provider: 'youtube',
            externalId: hit.videoId,
            title: hit.title,
            artist: hit.channel,
            // Week 2 has no scoring: the first result is taken as-is. Week 3 replaces this
            score: 1,
            decidedBy: 'rule',
          })
          .returning();
        const [row] = await tx
          .update(jobTracks)
          .set({ status: 'matched', selectedCandidateId: candidate!.id })
          .where(eq(jobTracks.id, track.id))
          .returning();
        return { track: row!, candidate: candidate! };
      });
      await this.events.publish(job.id, {
        type: 'track',
        track: toJobTrack(updated.track, updated.candidate),
      });
    }
  }

  /**
   * Called once BullMQ gives up on a job (attempts used up, or a JobFailure). Marks it failed
   * and, for failures on our side, gives the quota back exactly once (quota_refunded).
   */
  async fail(jobId: string, err: Error): Promise<void> {
    const failure = err instanceof JobFailure ? err : null;
    const message = failure?.message ?? '處理時發生錯誤，已重試多次仍失敗';
    const refund = failure ? failure.refund : true;

    const refunded = await this.db.transaction(async (tx) => {
      const [job] = await tx
        .update(conversionJobs)
        .set({ status: 'failed', error: message })
        .where(eq(conversionJobs.id, jobId))
        .returning();
      if (!job || !refund) return false;
      // Conditional flip: of two concurrent fail() calls only one gets a row back
      const flipped = await tx
        .update(conversionJobs)
        .set({ quotaRefunded: true })
        .where(and(eq(conversionJobs.id, jobId), eq(conversionJobs.quotaRefunded, false)))
        .returning({ id: conversionJobs.id });
      if (flipped.length === 0) return false;
      await tx
        .update(usageCounters)
        .set({ jobsUsed: sql`greatest(${usageCounters.jobsUsed} - 1, 0)` })
        .where(
          and(
            eq(usageCounters.userId, job.userId),
            eq(usageCounters.period, quotaPeriod(job.createdAt).period),
          ),
        );
      return true;
    });
    this.logger.warn(
      {
        jobId,
        code: failure?.code,
        refunded,
        err: err.message,
        // The upstream error behind a JobFailure (Anthropic 400, YouTube 403...) for debugging
        cause: failure?.cause instanceof Error ? failure.cause.message : undefined,
      },
      'conversion job failed',
    );
    await this.events.publish(jobId, { type: 'status', status: 'failed', error: message });
  }

  private async setStatus(jobId: string, status: JobStatus): Promise<void> {
    await this.db.update(conversionJobs).set({ status }).where(eq(conversionJobs.id, jobId));
    await this.events.publish(jobId, { type: 'status', status, error: null });
  }

  private async isAdmin(userId: string): Promise<boolean> {
    const user = await this.db.query.users.findFirst({ where: eq(users.id, userId) });
    return user?.role === 'admin';
  }
}
