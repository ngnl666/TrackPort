import { z } from 'zod';
import { LIMITS } from './limits.js';

export const JobStatus = z.enum([
  'queued',
  'parsing',
  'matching',
  'reviewing',
  'exporting',
  'done',
  'failed',
]);
export type JobStatus = z.infer<typeof JobStatus>;

export const TrackStatus = z.enum(['pending', 'matched', 'needs_review', 'skipped', 'failed']);
export type TrackStatus = z.infer<typeof TrackStatus>;

export const TargetPlatform = z.enum(['youtube', 'spotify']);
export type TargetPlatform = z.infer<typeof TargetPlatform>;

const nonEmptyLines = (text: string) => text.split(/\r?\n/).filter((l) => l.trim() !== '').length;

/** POST /jobs body. Week 2 accepts pasted text only; screenshots and playlist URLs arrive in week 4 */
export const CreateJobRequest = z.object({
  sourceType: z.literal('text'),
  text: z
    .string()
    .trim()
    .min(1, '請貼上至少一首歌')
    .max(LIMITS.maxSourceTextLength, `內容太長，最多 ${LIMITS.maxSourceTextLength} 字`)
    .refine((t) => nonEmptyLines(t) <= LIMITS.maxTracksPerJob, {
      message: `一次最多 ${LIMITS.maxTracksPerJob} 首歌`,
    }),
  targetPlatform: TargetPlatform.default('youtube'),
});
export type CreateJobRequest = z.infer<typeof CreateJobRequest>;

/** Sent as the Idempotency-Key header; the web form generates one per submission */
export const IdempotencyKey = z.string().min(8).max(128);

/** 202 from POST /jobs; a replayed Idempotency-Key returns the original job */
export const CreateJobResponse = z.object({
  jobId: z.uuid(),
  status: JobStatus,
});
export type CreateJobResponse = z.infer<typeof CreateJobResponse>;

export const DecidedBy = z.enum(['rule', 'llm', 'user']);
export type DecidedBy = z.infer<typeof DecidedBy>;
export const MatchSource = z.enum(['mapping', 'search']);
export type MatchSource = z.infer<typeof MatchSource>;

export const JobTrack = z.object({
  id: z.uuid(),
  position: z.number().int().nonnegative(),
  rawText: z.string(),
  artist: z.string().nullable(),
  title: z.string().nullable(),
  version: z.string().nullable(),
  status: TrackStatus,
  /** Selected YouTube video; null until matched */
  youtube: z
    .object({
      videoId: z.string(),
      title: z.string(),
      channel: z.string().nullable(),
      url: z.url(),
      /** Rule score 0..1, or the stored confidence when the mapping table answered */
      score: z.number(),
      /** Who picked this video; null while it is only the best guess awaiting review */
      decidedBy: DecidedBy.nullable(),
      /** mapping = answered by the mapping table without searching YouTube */
      source: MatchSource,
    })
    .nullable(),
  /** song.link page for the selected video */
  songlinkUrl: z.url().nullable(),
});
export type JobTrack = z.infer<typeof JobTrack>;

/** GET /jobs/:id */
export const JobResponse = z.object({
  id: z.uuid(),
  status: JobStatus,
  sourceType: z.enum(['text', 'screenshot', 'youtube_playlist']),
  targetPlatform: TargetPlatform,
  error: z.string().nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  tracks: z.array(JobTrack),
});
export type JobResponse = z.infer<typeof JobResponse>;

/**
 * Events on GET /jobs/:id/events (SSE). The SSE event name equals `type`; data is the JSON.
 * The stream replays from the start (or from Last-Event-ID), so a client can rebuild the
 * whole job from events alone. A settled `status` (done, failed, reviewing) is the last event.
 */
export const JobEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('status'), status: JobStatus, error: z.string().nullable() }),
  /** All parsed tracks at once, right after parsing */
  z.object({ type: z.literal('tracks'), tracks: z.array(JobTrack) }),
  /** One track changed (matched, failed, needs_review) */
  z.object({ type: z.literal('track'), track: JobTrack }),
  /** The job is paused until an external quota resets, then continues on its own */
  z.object({
    type: z.literal('waiting'),
    reason: z.literal('youtube_quota'),
    until: z.iso.datetime({ offset: true }),
  }),
]);
export type JobEvent = z.infer<typeof JobEvent>;

/**
 * The pipeline has stopped: done, failed, or reviewing (some tracks wait for the user to
 * confirm). The SSE stream ends on these.
 */
export const isTerminalStatus = (s: JobStatus) =>
  s === 'done' || s === 'failed' || s === 'reviewing';

/** Error body for 4xx/5xx responses the UI needs to explain */
export const ApiErrorBody = z.object({
  code: z.string(),
  message: z.string(),
  /** Set with quota_exhausted: when the monthly quota resets */
  resetsAt: z.iso.datetime({ offset: true }).optional(),
});
export type ApiErrorBody = z.infer<typeof ApiErrorBody>;
