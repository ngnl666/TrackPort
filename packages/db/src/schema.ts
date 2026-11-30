import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

export const userRole = pgEnum('user_role', ['admin', 'user']);
export const oauthProvider = pgEnum('oauth_provider', ['google', 'spotify']);
export const sourceType = pgEnum('source_type', ['text', 'screenshot', 'youtube_playlist']);
export const platform = pgEnum('platform', ['youtube', 'spotify']);
export const jobStatus = pgEnum('job_status', [
  'queued',
  'parsing',
  'matching',
  'reviewing',
  'exporting',
  'done',
  'failed',
]);
export const trackStatus = pgEnum('track_status', [
  'pending',
  'matched',
  'needs_review',
  'skipped',
  'failed',
]);
export const decidedBy = pgEnum('decided_by', ['rule', 'llm', 'user']);
export const llmPurpose = pgEnum('llm_purpose', ['parse_text', 'parse_image', 'judge']);
export const cacheLayer = pgEnum('cache_layer', ['none', 'mapping', 'semantic', 'exact_image']);

/** 使用者（以 Google 登入）與每月任務上限 */
export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  googleSub: text('google_sub').notNull().unique(),
  email: text('email').notNull(),
  name: text('name'),
  avatarUrl: text('avatar_url'),
  role: userRole('role').notNull().default('user'),
  jobQuota: integer('job_quota').notNull().default(10),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** 每月已用次數，用原子 upsert 扣除；(user_id, period) 唯一 */
export const usageCounters = pgTable(
  'usage_counters',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    period: text('period').notNull(),
    jobsUsed: integer('jobs_used').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.userId, t.period] })],
);

/** 各平台的授權；token 以 AES-GCM 加密存放 */
export const oauthAccounts = pgTable(
  'oauth_accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: oauthProvider('provider').notNull(),
    providerAccountId: text('provider_account_id').notNull(),
    accessTokenEnc: text('access_token_enc'),
    refreshTokenEnc: text('refresh_token_enc'),
    scopes: text('scopes')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [unique('oauth_accounts_user_provider_uq').on(t.userId, t.provider)],
);

/** 一次轉換任務；status 為狀態機（見核心流程） */
export const conversionJobs = pgTable(
  'conversion_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sourceType: sourceType('source_type').notNull(),
    sourcePayload: jsonb('source_payload').notNull(),
    targetPlatform: platform('target_platform').notNull(),
    status: jobStatus('status').notNull().default('queued'),
    targetPlaylistId: text('target_playlist_id'),
    idempotencyKey: text('idempotency_key').notNull(),
    quotaRefunded: boolean('quota_refunded').notNull().default(false),
    error: text('error'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('conversion_jobs_user_idempotency_uq').on(t.userId, t.idempotencyKey),
    index('conversion_jobs_user_created_idx').on(t.userId, t.createdAt),
  ],
);

/** 任務中的每一首歌 */
export const jobTracks = pgTable(
  'job_tracks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    jobId: uuid('job_id')
      .notNull()
      .references(() => conversionJobs.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    rawText: text('raw_text').notNull(),
    artist: text('artist'),
    title: text('title'),
    version: text('version'),
    parseConfidence: real('parse_confidence'),
    status: trackStatus('status').notNull().default('pending'),
    selectedCandidateId: uuid('selected_candidate_id'),
  },
  (t) => [unique('job_tracks_job_position_uq').on(t.jobId, t.position)],
);

/** 每首歌的比對候選與分數 */
export const trackCandidates = pgTable(
  'track_candidates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    jobTrackId: uuid('job_track_id')
      .notNull()
      .references(() => jobTracks.id, { onDelete: 'cascade' }),
    provider: platform('provider').notNull(),
    externalId: text('external_id').notNull(),
    title: text('title').notNull(),
    artist: text('artist'),
    durationMs: integer('duration_ms'),
    score: real('score').notNull(),
    decidedBy: decidedBy('decided_by'),
  },
  (t) => [index('track_candidates_job_track_idx').on(t.jobTrackId)],
);

/** MusicBrainz 標準化後的曲目 */
export const canonicalTracks = pgTable(
  'canonical_tracks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    mbid: text('mbid').unique(),
    isrc: text('isrc'),
    artist: text('artist').notNull(),
    title: text('title').notNull(),
    durationMs: integer('duration_ms'),
    createdAt: createdAt(),
  },
  (t) => [index('canonical_tracks_isrc_idx').on(t.isrc)],
);

/** 全站共用的曲目對應表；(platform, canonical_track_id) 唯一 */
export const platformMappings = pgTable(
  'platform_mappings',
  {
    canonicalTrackId: uuid('canonical_track_id')
      .notNull()
      .references(() => canonicalTracks.id, { onDelete: 'cascade' }),
    platform: platform('platform').notNull(),
    externalId: text('external_id').notNull(),
    confidence: real('confidence').notNull(),
    source: decidedBy('source').notNull(),
    confirmedCount: integer('confirmed_count').notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.platform, t.canonicalTrackId] })],
);

/** 每次 AI 呼叫的成本與快取紀錄，也是每日預算的依據 */
export const llmCalls = pgTable(
  'llm_calls',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    jobId: uuid('job_id').references(() => conversionJobs.id, { onDelete: 'set null' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    purpose: llmPurpose('purpose').notNull(),
    model: text('model').notNull(),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    costUsd: numeric('cost_usd', { precision: 12, scale: 6 }).notNull().default('0'),
    cacheLayer: cacheLayer('cache_layer').notNull().default('none'),
    latencyMs: integer('latency_ms').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('llm_calls_created_idx').on(t.createdAt)],
);

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type ConversionJob = typeof conversionJobs.$inferSelect;
