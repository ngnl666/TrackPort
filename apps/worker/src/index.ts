export {
  MUSICBRAINZ_CLIENT,
  MusicBrainzApi,
  type MusicBrainzClient,
  type Recording,
} from './adapters/musicbrainz.adapter.js';
export {
  parseVideoId,
  songlinkUrl,
  YOUTUBE_CLIENT,
  YouTubeApi,
  youtubeUrl,
  type VideoDetails,
  type VideoResult,
  type YouTubeClient,
} from './adapters/youtube.adapter.js';
export {
  PLAYLIST_COSTS,
  PlaylistGone,
  playlistUrl,
  YOUTUBE_PLAYLISTS,
  YouTubePlaylistApi,
  type PlaylistClient,
  type PlaylistClientFactory,
} from './adapters/youtube-playlists.js';
export { BudgetService } from './budget.service.js';
export { WORKER_CONFIG, type WorkerConfig } from './config.js';
export { ConversionQueue, CONVERSION_QUEUE } from './conversion-queue.js';
export { tracksToCsv } from './csv.js';
export { EXPORT_QUEUE, ExportQueue } from './export/export-queue.js';
export { ExportProcessor, type ExportJobData } from './export/export.processor.js';
export { failures, JobFailure, QuotaExhausted } from './errors.js';
export { createRecordingFetch, HTTP_FETCH, type ExternalApiMode } from './http/recording-fetch.js';
export { JobEventsService, jobEventsKey, type StoredJobEvent } from './job-events.service.js';
export { loadJobTracks, toJobTrack } from './job-view.js';
export { RedisRateLimiter } from './matching/rate-limiter.js';
export { ARBITER, ClaudeArbiter, type Arbiter, type ArbiterVerdict } from './llm/arbiter.js';
export { callCostUsd } from './llm/pricing.js';
export {
  ClaudeTrackParser,
  PARSE_MODEL,
  TRACK_PARSER,
  type LlmCallRecord,
  type ParsedTrack,
  type TrackParser,
} from './llm/track-parser.js';
export {
  MAPPING_STORE,
  PgMappingStore,
  type MappedVideo,
  type MappingStore,
} from './matching/mapping-store.js';
export {
  MatchingEngine,
  type MatchContext,
  type MatchResult,
  type QuotaBudget,
} from './matching/matching-engine.js';
export { aliasKey, normalizeText } from './matching/normalize.js';
export { quotaDay, YOUTUBE_QUOTA, YouTubeQuotaBudget } from './matching/quota-budget.js';
export {
  GOOGLE_TOKENS,
  GoogleTokenStore,
  YOUTUBE_SCOPE,
  type AccessTokenSource,
  type GrantedTokens,
} from './oauth/google-tokens.js';
export { TokenCipher, tokenContext } from './oauth/token-cipher.js';
export {
  PROMOTE_VOTES,
  ReviewError,
  TrackReviewService,
  type Reviewer,
} from './review/track-review.service.js';
export { confirmsCachedVideo, decide, scoreCandidate, THRESHOLDS } from './matching/score.js';
export { PipelineModule } from './pipeline.module.js';
export { WorkerModule } from './worker.module.js';
export {
  cosineDistance,
  EMBEDDER,
  EMBEDDING_DIM,
  EMBEDDING_MODEL,
  LocalEmbedder,
  songText,
  type Embedder,
} from './matching/embedding.service.js';
export {
  AUDIT_KEY,
  JUDGE_PROMPT_VERSION,
  RedisJudgeCache,
  SCACHE_MAX_DISTANCE,
  type CachedVerdict,
  type JudgeCache,
  type JudgeCacheOptions,
} from './matching/semantic-cache.service.js';
export {
  ClaudeScreenshotParser,
  IMAGE_PARSE_MODEL,
  IMAGE_PROMPT_VERSION,
  SCREENSHOT_PARSER,
  type ScreenshotImage,
  type ScreenshotParser,
} from './llm/screenshot-parser.js';
export {
  SPOTIFY_CLIENTS,
  SpotifyApi,
  SpotifyPause,
  spotifyPlaylistUrl,
  type SpotifyCatalog,
  type SpotifyClient,
  type SpotifyClientFactory,
  type SpotifyTrack,
} from './adapters/spotify.adapter.js';
export { SpotifyResolver } from './export/spotify-resolver.js';
export {
  SPOTIFY_SCOPES,
  SPOTIFY_TOKENS,
  SpotifyTokenStore,
  type SpotifyGrant,
} from './oauth/spotify-tokens.js';
export {
  instrumentFetch,
  METRICS,
  Metrics,
  serviceOf,
  type CacheLayer,
  type ExternalService,
  type MetricsSources,
} from './metrics.js';
