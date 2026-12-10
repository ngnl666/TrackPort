/**
 * What the worker needs from the environment. The api validates the env and passes this in
 * through WorkerModule.forRoot, so the worker package never reads process.env itself.
 */
export interface WorkerConfig {
  redisUrl: string;
  /** Unset: parsing fails the job with parser_not_configured (and refunds the quota) */
  anthropicApiKey?: string;
  /** Unset: matching fails the job with youtube_not_configured (and refunds the quota) */
  youtubeApiKey?: string;
  /** Site-wide Claude spend per Taipei day; non-admin AI work stops once it is reached */
  claudeDailyBudgetUsd: number;
  /** Parallel conversion jobs in this process */
  concurrency: number;
  /** BullMQ key prefix; tests use their own so a running dev server never takes their jobs */
  queuePrefix: string;
  /** Contact for the MusicBrainz User-Agent (an email or URL). Unset: matching skips MusicBrainz */
  musicbrainzContact?: string;
  /** live in production; record or replay locally to develop without spending quota */
  externalApiMode: 'live' | 'record' | 'replay' | 'fill';
  /** Where record mode writes fixtures and replay mode reads them; default apps/worker/fixtures/http */
  fixturesDir?: string;
  /** Daily YouTube budget; search.list has its own cap of about 100 calls */
  youtubeSearchesPerDay: number;
  youtubeUnitsPerDay: number;
  /** Refreshes users' YouTube tokens for export; the same OAuth client as login */
  googleClientId?: string;
  googleClientSecret?: string;
  /** 32 bytes, base64: AES-GCM key for OAuth tokens at rest. Unset: YouTube export is off */
  tokenEncryptionKey?: string;
  /** Spotify app (Personal tier, PKCE: no secret). Unset: Spotify export is off */
  spotifyClientId?: string;
  /** Semantic cache before Claude's arbitration; loads the local embedding model */
  semanticCache?: boolean;
  /** Embedding model location; default: Transformers.js' own cache in node_modules */
  modelCacheDir?: string;
}

export const WORKER_CONFIG = Symbol.for('trackport.worker-config');

// Same Symbol.for keys as apps/api/src/infra/tokens.ts, so both resolve one provider
export const DB = Symbol.for('trackport.db');
export const REDIS = Symbol.for('trackport.redis');
