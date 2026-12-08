export {
  MUSICBRAINZ_CLIENT,
  MusicBrainzApi,
  type MusicBrainzClient,
  type Recording,
} from './adapters/musicbrainz.adapter.js';
export {
  songlinkUrl,
  YOUTUBE_CLIENT,
  YouTubeApi,
  youtubeUrl,
  type VideoResult,
  type YouTubeClient,
} from './adapters/youtube.adapter.js';
export { BudgetService } from './budget.service.js';
export { WORKER_CONFIG, type WorkerConfig } from './config.js';
export { ConversionQueue, CONVERSION_QUEUE } from './conversion-queue.js';
export { tracksToCsv } from './csv.js';
export { JobFailure, QuotaExhausted } from './errors.js';
export { createRecordingFetch, type ExternalApiMode } from './http/recording-fetch.js';
export { JobEventsService, jobEventsKey, type StoredJobEvent } from './job-events.service.js';
export { loadJobTracks, toJobTrack } from './job-view.js';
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
export type { MappedVideo, MappingStore } from './matching/mapping-store.js';
export {
  MatchingEngine,
  type MatchContext,
  type MatchResult,
  type QuotaBudget,
} from './matching/matching-engine.js';
export { aliasKey, normalizeText } from './matching/normalize.js';
export { quotaDay, YouTubeQuotaBudget } from './matching/quota-budget.js';
export { decide, scoreCandidate, THRESHOLDS } from './matching/score.js';
export { PipelineModule } from './pipeline.module.js';
export { WorkerModule } from './worker.module.js';
