import { UnrecoverableError } from 'bullmq';

/**
 * A failure that retrying cannot fix. BullMQ skips the remaining attempts for UnrecoverableError.
 * `refund` says whether the user gets the job's quota back: true for our side (budget, config,
 * outages), false when the input itself was the problem.
 */
export class JobFailure extends UnrecoverableError {
  constructor(
    readonly code: string,
    /** Shown to the user, so it never carries upstream error text */
    message: string,
    readonly refund: boolean,
    /** The upstream error, for logs only */
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'JobFailure';
  }
}

export const failures = {
  budgetExhausted: () =>
    new JobFailure('daily_budget_exhausted', '今日全站 AI 預算已用完，請明天再試', true),
  parserNotConfigured: () =>
    new JobFailure('parser_not_configured', '伺服器尚未設定 ANTHROPIC_API_KEY', true),
  youtubeNotConfigured: () =>
    new JobFailure('youtube_not_configured', '伺服器尚未設定 YOUTUBE_API_KEY', true),
  noTracks: () => new JobFailure('no_tracks_found', '在貼上的內容裡找不到任何歌曲', false),
  refused: () => new JobFailure('parse_refused', 'AI 無法處理這段內容', false),
  /** Bad key, no credit, no permission: an operator has to fix it, retrying cannot */
  claudeUnavailable: (cause: unknown) =>
    new JobFailure('claude_unavailable', 'AI 服務目前無法使用，請稍後再試', true, cause),
  youtubeQuotaExceeded: (cause: unknown) =>
    new JobFailure(
      'youtube_quota_exceeded',
      '今日 YouTube 搜尋配額已用完，請明天再試',
      true,
      cause,
    ),
  youtubeUnavailable: (cause: unknown) =>
    new JobFailure('youtube_unavailable', 'YouTube 搜尋目前無法使用，請稍後再試', true, cause),
};
