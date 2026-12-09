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
import { TRACK_PARSER, type LlmCallRecord, type TrackParser } from './llm/track-parser.js';
import { MatchingEngine, type MatchContext } from './matching/matching-engine.js';

type JobRow = typeof conversionJobs.$inferSelect;
type TrackRow = typeof jobTracks.$inferSelect;

/** Jobs in these states are finished for the pipeline; reviewing waits for the user */
const SETTLED: JobStatus[] = ['done', 'failed', 'reviewing'];

/**
 * parse -> match each track -> done (or reviewing when some tracks need the user).
 * Every step saves to Postgres before moving on, and a retried or resumed attempt skips what
 * is already saved, so a failure, or a wait for the YouTube quota, never repeats a Claude call
 * or a YouTube search that already succeeded.
 */
@Injectable()
export class ConversionProcessor {
  private readonly logger = new Logger(ConversionProcessor.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(TRACK_PARSER) private readonly parser: TrackParser | null,
    @Inject(MatchingEngine) private readonly engine: MatchingEngine,
    @Inject(BudgetService) private readonly budget: BudgetService,
    @Inject(JobEventsService) private readonly events: JobEventsService,
  ) {}

  async process(jobId: string): Promise<void> {
    const job = await this.db.query.conversionJobs.findFirst({
      where: eq(conversionJobs.id, jobId),
    });
    if (!job || SETTLED.includes(job.status)) return;
    const isAdmin = await this.isAdmin(job.userId);

    await this.parse(job, isAdmin);
    const needsReview = await this.match(job, isAdmin);
    await this.setStatus(job.id, needsReview ? 'reviewing' : 'done');
  }

  private async parse(job: JobRow, isAdmin: boolean): Promise<void> {
    const existing = await this.db
      .select({ id: jobTracks.id })
      .from(jobTracks)
      .where(eq(jobTracks.jobId, job.id))
      .limit(1);
    if (existing.length > 0) return; // parsed by an earlier attempt

    await this.setStatus(job.id, 'parsing');
    if (!this.parser) throw failures.parserNotConfigured();
    if (!isAdmin && (await this.budget.isExhausted())) throw failures.budgetExhausted();

    const text = (job.sourcePayload as { text: string }).text;
    const { tracks, call } = await this.parser.parseText(text);
    // Record the spend before anything else can fail: the call has been billed either way
    await this.recordClaudeCall(job, 'parse_text', call);
    if (tracks.length === 0) throw failures.noTracks();

    const rows = await this.db
      .insert(jobTracks)
      .values(
        tracks.map((t, position) => ({
          jobId: job.id,
          position,
          rawText: t.raw,
          artist: t.artist,
          artistAliases: t.artistAliases,
          title: t.title,
          titleAliases: t.titleAliases,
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

  /** Returns whether any track is left for manual review */
  private async match(job: JobRow, isAdmin: boolean): Promise<boolean> {
    await this.setStatus(job.id, 'matching');
    const ctx: MatchContext = {
      userId: job.userId,
      mayUseClaude: async () => isAdmin || !(await this.budget.isExhausted()),
      recordClaudeCall: (call) => this.recordClaudeCall(job, 'judge', call),
    };
    const pending = await this.db
      .select()
      .from(jobTracks)
      .where(and(eq(jobTracks.jobId, job.id), eq(jobTracks.status, 'pending')))
      .orderBy(asc(jobTracks.position));

    // A QuotaExhausted thrown here leaves the remaining tracks pending; the delayed job resumes
    for (const track of pending) await this.matchTrack(job, track, ctx);

    const review = await this.db
      .select({ id: jobTracks.id })
      .from(jobTracks)
      .where(and(eq(jobTracks.jobId, job.id), eq(jobTracks.status, 'needs_review')))
      .limit(1);
    return review.length > 0;
  }

  private async matchTrack(job: JobRow, track: TrackRow, ctx: MatchContext): Promise<void> {
    const result = await this.engine.match(
      {
        artist: track.artist,
        artistAliases: track.artistAliases,
        title: track.title ?? track.rawText,
        titleAliases: track.titleAliases,
        version: track.version,
      },
      ctx,
    );

    const saved = await this.db.transaction(async (tx) => {
      const rows =
        result.candidates.length === 0
          ? []
          : await tx
              .insert(trackCandidates)
              .values(
                result.candidates.map((c, i) => ({
                  jobTrackId: track.id,
                  provider: 'youtube' as const,
                  externalId: c.videoId,
                  title: c.title,
                  artist: c.channel,
                  durationMs: c.durationMs,
                  score: c.score,
                  decidedBy: i === result.selected ? result.decidedBy : null,
                })),
              )
              .returning();
      const chosenId =
        result.selected === null ? null : result.candidates[result.selected]!.videoId;
      const selected = rows.find((r) => r.externalId === chosenId) ?? null;
      const [row] = await tx
        .update(jobTracks)
        .set({
          status: result.status,
          selectedCandidateId: selected?.id ?? null,
          canonicalTrackId: result.canonicalTrackId,
          matchSource: result.candidates.length > 0 ? result.source : null,
        })
        .where(eq(jobTracks.id, track.id))
        .returning();
      return { track: row!, selected };
    });
    await this.events.publish(job.id, {
      type: 'track',
      track: toJobTrack(saved.track, saved.selected),
    });
  }

  private async recordClaudeCall(
    job: JobRow,
    purpose: 'parse_text' | 'judge',
    call: LlmCallRecord,
  ): Promise<void> {
    await this.db.insert(llmCalls).values({
      jobId: job.id,
      userId: job.userId,
      purpose,
      model: call.model,
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      costUsd: call.costUsd.toFixed(6),
      latencyMs: call.latencyMs,
    });
    await this.budget.add(call.costUsd);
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

  /** The job waits for the YouTube quota to reset; the page shows when it will continue */
  async waitForQuota(jobId: string, until: number): Promise<void> {
    this.logger.log({ jobId, until: new Date(until).toISOString() }, 'waiting for YouTube quota');
    await this.events.publish(jobId, {
      type: 'waiting',
      reason: 'youtube_quota',
      until: new Date(until).toISOString(),
    });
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
