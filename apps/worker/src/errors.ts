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

/**
 * An external daily quota is used up. Not a failure: the processor moves the BullMQ job to the
 * delayed set until the quota resets, and the job continues where it stopped.
 */
export class QuotaExhausted extends Error {
  constructor(
    readonly service: 'youtube',
    readonly upstream?: unknown,
  ) {
    super(`${service} daily quota exhausted`);
    this.name = 'QuotaExhausted';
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
  playlistNotFound: (cause: unknown) =>
    new JobFailure(
      'playlist_not_found',
      '找不到這個播放清單，或它是私人清單。請確認網址，並把清單設成公開或不公開。',
      false,
      cause,
    ),
  emptyPlaylist: () => new JobFailure('empty_playlist', '這個播放清單裡沒有可以播放的影片', false),
  /** A retried screenshot job whose images were already dropped; should not happen */
  imagesGone: () => new JobFailure('images_gone', '截圖已不在伺服器上，請重新上傳', true),
  refused: () => new JobFailure('parse_refused', 'AI 無法處理這段內容', false),
  /** Bad key, no credit, no permission: an operator has to fix it, retrying cannot */
  claudeUnavailable: (cause: unknown) =>
    new JobFailure('claude_unavailable', 'AI 服務目前無法使用，請稍後再試', true, cause),
  youtubeUnavailable: (cause: unknown) =>
    new JobFailure('youtube_unavailable', 'YouTube 搜尋目前無法使用，請稍後再試', true, cause),
  /** Revoked, expired (7 days while the OAuth app is in Testing) or missing the YouTube scope */
  youtubeReauthorize: (cause?: unknown) =>
    new JobFailure(
      'youtube_reauthorize',
      'YouTube 授權已失效，請重新連結 YouTube 帳號',
      false,
      cause,
    ),
  youtubeNoChannel: (cause: unknown) =>
    new JobFailure(
      'youtube_no_channel',
      '這個 Google 帳號還沒有 YouTube 頻道，請先到 YouTube 建立頻道',
      false,
      cause,
    ),
  exportUnavailable: (cause: unknown) =>
    new JobFailure('export_unavailable', 'YouTube 匯出目前無法使用，請稍後再試', false, cause),
};
