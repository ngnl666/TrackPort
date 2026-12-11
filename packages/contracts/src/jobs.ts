import { z } from 'zod';
import { LIMITS } from './limits.js';
import { parsePlaylistLink } from './youtube.js';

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

export const UNSUPPORTED_PLAYLIST_MESSAGE =
  '這種清單無法讀取（自動產生的合輯、喜歡的影片、稍後觀看）。請改用公開或不公開的播放清單。';

export const ScreenshotMediaType = z.enum(['image/jpeg', 'image/png', 'image/webp']);
export type ScreenshotMediaType = z.infer<typeof ScreenshotMediaType>;

/** base64 is 4/3 of the bytes; checked again on the decoded bytes by the api */
const maxBase64 = Math.ceil(LIMITS.maxScreenshotBytes / 3) * 4;

/** POST /jobs body: pasted text, a YouTube playlist link, or up to 3 screenshots */
export const CreateJobRequest = z.discriminatedUnion('sourceType', [
  z.object({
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
  }),
  z.object({
    sourceType: z.literal('youtube_playlist'),
    url: z
      .string()
      .trim()
      .max(500)
      .superRefine((url, ctx) => {
        const link = parsePlaylistLink(url);
        if (!link) ctx.addIssue({ code: 'custom', message: '請貼上 YouTube 播放清單網址' });
        else if ('unsupported' in link)
          ctx.addIssue({ code: 'custom', message: UNSUPPORTED_PLAYLIST_MESSAGE });
      }),
    targetPlatform: TargetPlatform.default('youtube'),
  }),
  z.object({
    sourceType: z.literal('screenshot'),
    images: z
      .array(
        z.object({
          mediaType: ScreenshotMediaType,
          data: z.base64().max(maxBase64, '圖片太大，請換一張較小的截圖'),
        }),
      )
      .min(1, '請選擇至少一張截圖')
      .max(LIMITS.maxScreenshotsPerJob, `一次最多 ${LIMITS.maxScreenshotsPerJob} 張截圖`),
    targetPlatform: TargetPlatform.default('youtube'),
  }),
]);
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
/** playlist = the video the track came from in the source YouTube playlist; no search needed */
export const MatchSource = z.enum(['mapping', 'search', 'playlist']);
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
  /**
   * Album or single cover from the Cover Art Archive, when MusicBrainz knows the release.
   * Clients fall back to the selected video's thumbnail (youtubeThumbnail)
   */
  coverUrl: z.url().nullable(),
  /** The user's checkbox: false = stays matched but is left out of exports */
  included: z.boolean(),
  /** Place in the playlist (0-based); equals position until the user drags songs around */
  order: z.number().int().nonnegative(),
});
export type JobTrack = z.infer<typeof JobTrack>;

/** Platforms a job's matched songs can be exported to as a playlist */
export const ExportTarget = z.enum(['youtube', 'spotify']);
export type ExportTarget = z.infer<typeof ExportTarget>;

/** One platform's playlist for a job */
export const PlaylistExport = z.object({
  /** Set once the first export created the playlist */
  playlistUrl: z.url().nullable(),
  exportedAt: z.iso.datetime({ offset: true }).nullable(),
  /** Why the last export failed; null after a successful one */
  error: z.string().nullable(),
  /** Positions (0-based) of songs the last export left out: not on the platform, or refused */
  missing: z.array(z.number().int().nonnegative()),
});
export type PlaylistExport = z.infer<typeof PlaylistExport>;

/** GET /jobs/:id */
export const JobResponse = z.object({
  id: z.uuid(),
  status: JobStatus,
  sourceType: z.enum(['text', 'screenshot', 'youtube_playlist']),
  targetPlatform: TargetPlatform,
  error: z.string().nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  tracks: z.array(JobTrack),
  /**
   * The last progress event at the time of this snapshot. A client opens the SSE stream with
   * `?after=` this id, so it gets only what happened after the snapshot (nothing twice, no gap)
   */
  eventsCursor: z.string().nullable(),
  /** Each platform's playlist; null until the first export to that platform */
  exports: z.object({
    youtube: PlaylistExport.nullable(),
    spotify: PlaylistExport.nullable(),
  }),
  /** The public page /s/{shareSlug}; null while the job is not shared */
  shareSlug: z.string().nullable(),
});
export type JobResponse = z.infer<typeof JobResponse>;

/** A stored YouTube candidate of one track, for the review screen */
export const ReviewCandidate = z.object({
  id: z.uuid(),
  videoId: z.string(),
  title: z.string(),
  channel: z.string().nullable(),
  durationMs: z.number().int().nullable(),
  /** Rule score 0..1 */
  score: z.number(),
  url: z.url(),
});
export type ReviewCandidate = z.infer<typeof ReviewCandidate>;

export const ReviewTrack = JobTrack.extend({
  /** Best first. A track answered by the mapping table has only the mapped video */
  candidates: z.array(ReviewCandidate),
});
export type ReviewTrack = z.infer<typeof ReviewTrack>;

/** GET /jobs/:id/tracks */
export const JobTracksResponse = z.object({ tracks: z.array(ReviewTrack) });
export type JobTracksResponse = z.infer<typeof JobTracksResponse>;

/**
 * PATCH /jobs/:id/tracks/:trackId. Works on any track, not only those waiting for review:
 * pick a stored candidate, give any YouTube video by URL or id, or leave the track out
 */
export const ReviewTrackRequest = z.discriminatedUnion('action', [
  z.object({ action: z.literal('select'), candidateId: z.uuid() }),
  z.object({ action: z.literal('video'), video: z.string().trim().min(1).max(300) }),
  z.object({ action: z.literal('skip') }),
  /** Tick or untick: an unticked track needs no review and is left out of exports */
  z.object({ action: z.literal('include'), included: z.boolean() }),
]);
export type ReviewTrackRequest = z.infer<typeof ReviewTrackRequest>;

export const ReviewTrackResponse = z.object({
  track: ReviewTrack,
  /** reviewing turns into done once no track waits for review */
  jobStatus: JobStatus,
});
export type ReviewTrackResponse = z.infer<typeof ReviewTrackResponse>;

export const PlaylistPrivacy = z.enum(['private', 'unlisted', 'public']);
export type PlaylistPrivacy = z.infer<typeof PlaylistPrivacy>;

/** POST /jobs/:id/export. Exporting again adds only what the playlist does not have yet */
export const ExportRequest = z.object({
  target: ExportTarget,
  title: z.string().trim().min(1, '請輸入播放清單名稱').max(150, '名稱最多 150 字'),
  privacy: PlaylistPrivacy.default('private'),
});
export type ExportRequest = z.infer<typeof ExportRequest>;

/** 202 from POST /jobs/:id/export; open the SSE stream with `?after=eventsCursor` */
export const ExportResponse = z.object({
  status: z.literal('exporting'),
  eventsCursor: z.string(),
});
export type ExportResponse = z.infer<typeof ExportResponse>;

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
    /** youtube_quota: the daily quota (Pacific midnight); spotify_rate_limit: Spotify's 429 */
    reason: z.enum(['youtube_quota', 'spotify_rate_limit']),
    until: z.iso.datetime({ offset: true }),
  }),
  /** Export progress; a `status` done follows the final one (state done or failed) */
  z.object({
    type: z.literal('export'),
    target: ExportTarget,
    state: z.enum(['running', 'done', 'failed']),
    /** Songs in the playlist that came from this job, out of `total` to export */
    added: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    /**
     * Songs left out: a video YouTube refused (deleted or private), or a song not found on
     * Spotify
     */
    unavailable: z.number().int().nonnegative(),
    /** Positions (0-based) of the songs left out so far; complete in the final event */
    missing: z.array(z.number().int().nonnegative()),
    /** What this sync changed in the playlist: songs put in, taken out, moved into place */
    inserted: z.number().int().nonnegative().default(0),
    removed: z.number().int().nonnegative().default(0),
    moved: z.number().int().nonnegative().default(0),
    playlistUrl: z.url().nullable(),
    error: z.string().nullable(),
    /** The platform's authorization is gone or lacks the scope: connect the account again */
    reauthorize: z.boolean(),
  }),
]);
export type JobEvent = z.infer<typeof JobEvent>;

/**
 * The pipeline has stopped: done, failed, or reviewing (some tracks wait for the user to
 * confirm). The SSE stream ends on these. An export moves a done job to exporting and back.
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

/** PUT /jobs/:id/order: every track id of the job, in the new playlist order */
export const ReorderRequest = z.object({
  trackIds: z.array(z.uuid()).min(1).max(LIMITS.maxTracksPerJob),
});
export type ReorderRequest = z.infer<typeof ReorderRequest>;

/** POST /jobs/:id/share: the public read-only page's slug (the same one on every call) */
export const ShareResponse = z.object({ slug: z.string() });
export type ShareResponse = z.infer<typeof ShareResponse>;

/** One song on a shared page: only what the playlist shows, nothing about the owner */
export const SharedTrack = z.object({
  id: z.uuid(),
  artist: z.string().nullable(),
  title: z.string(),
  coverUrl: z.url().nullable(),
  youtube: z.object({ videoId: z.string(), url: z.url() }).nullable(),
  songlinkUrl: z.url().nullable(),
});
export type SharedTrack = z.infer<typeof SharedTrack>;

/** GET /share/:slug, public: the ticked, matched songs in playlist order */
export const SharedPlaylist = z.object({
  slug: z.string(),
  createdAt: z.iso.datetime({ offset: true }),
  tracks: z.array(SharedTrack),
});
export type SharedPlaylist = z.infer<typeof SharedPlaylist>;

/** POST /share/:slug/copy: the viewer's own job holding the shared songs, ready to export */
export const CopySharedResponse = z.object({ jobId: z.uuid() });
export type CopySharedResponse = z.infer<typeof CopySharedResponse>;
