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
/** How a track was matched: the mapping table (no search, no Claude) or a YouTube search */
export const matchSource = pgEnum('match_source', ['mapping', 'search', 'playlist']);
export const cacheLayer = pgEnum('cache_layer', ['none', 'mapping', 'semantic', 'exact_image']);

/** Users (Google sign-in) and their monthly job quota */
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

/** Jobs used per month, decremented with an atomic upsert; (user_id, period) is unique */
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

/** Per-platform authorizations; tokens are stored AES-GCM encrypted */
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

/** One conversion job; status is a state machine (see the core flow in the spec) */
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
    idempotencyKey: text('idempotency_key').notNull(),
    quotaRefunded: boolean('quota_refunded').notNull().default(false),
    error: text('error'),
    /** Public read-only link /s/{shareSlug}; null until the owner shares the job */
    shareSlug: text('share_slug').unique(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('conversion_jobs_user_idempotency_uq').on(t.userId, t.idempotencyKey),
    index('conversion_jobs_user_created_idx').on(t.userId, t.createdAt),
  ],
);

/**
 * A job's playlist on one platform. One job can be exported to YouTube and to Spotify. Every
 * export syncs the playlist with the job: adds what is missing, removes what TrackPort put
 * there that is no longer ticked, and puts the songs in the job's order. Each attempt reads
 * the playlist first, so retries never duplicate songs.
 */
export const playlistExports = pgTable(
  'playlist_exports',
  {
    jobId: uuid('job_id')
      .notNull()
      .references(() => conversionJobs.id, { onDelete: 'cascade' }),
    platform: platform('platform').notNull(),
    /** Saved as soon as the playlist exists, before anything is added */
    playlistId: text('playlist_id'),
    /** When the last export finished */
    exportedAt: timestamp('exported_at', { withTimezone: true }),
    /** Why the last export failed; cleared when the next one starts */
    error: text('error'),
    /**
     * Positions (0-based) of matched songs the last export could not add: not found on
     * Spotify, or a video YouTube refused. Shown to the user, who can add them by hand
     */
    missing: integer('missing')
      .array()
      .notNull()
      .default(sql`'{}'::integer[]`),
    /**
     * Video ids or track URIs TrackPort put in the playlist. A sync removes only these when
     * they are unticked; songs the user added by hand stay. Null for playlists exported before
     * this was recorded: everything in them counts as TrackPort's
     */
    managedItems: text('managed_items').array(),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.jobId, t.platform] })],
);

/** Each track within a job */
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
    /** Other names of the performer from parsing (金泰亨 -> V); used only to recognise videos */
    artistAliases: text('artist_aliases')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    title: text('title'),
    /** Romanized or English titles from parsing; a fallback search when the original finds nothing */
    titleAliases: text('title_aliases')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    version: text('version'),
    parseConfidence: real('parse_confidence'),
    status: trackStatus('status').notNull().default('pending'),
    selectedCandidateId: uuid('selected_candidate_id'),
    /** The canonical track this one resolved to; links the job to the shared mapping table */
    canonicalTrackId: uuid('canonical_track_id').references(() => canonicalTracks.id, {
      onDelete: 'set null',
    }),
    matchSource: matchSource('match_source'),
    /** For a YouTube playlist source: the video this track came from, tried before searching */
    sourceVideoId: text('source_video_id'),
    /** The user's checkbox: unticked tracks stay matched but are left out of exports */
    included: boolean('included').notNull().default(true),
    /** Playlist order the user dragged into place; null = position (the order pasted) */
    playlistOrder: integer('playlist_order'),
  },
  (t) => [unique('job_tracks_job_position_uq').on(t.jobId, t.position)],
);

/** Match candidates and scores for each track */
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

/** Tracks normalized via MusicBrainz */
export const canonicalTracks = pgTable(
  'canonical_tracks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    mbid: text('mbid').unique(),
    isrc: text('isrc'),
    artist: text('artist').notNull(),
    title: text('title').notNull(),
    durationMs: integer('duration_ms'),
    /** MusicBrainz release group (album or single) for the cover: Cover Art Archive by this id */
    releaseGroupMbid: text('release_group_mbid'),
    createdAt: createdAt(),
  },
  (t) => [index('canonical_tracks_isrc_idx').on(t.isrc)],
);

/** Site-wide track mapping table; (platform, canonical_track_id) is unique */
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

/**
 * One user's manual choice for a song: their own next jobs use it at once, and the shared
 * mapping follows only when enough users agree (or an admin decided), so one account cannot
 * rewrite the site-wide answer for everybody.
 */
export const mappingVotes = pgTable(
  'mapping_votes',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    canonicalTrackId: uuid('canonical_track_id')
      .notNull()
      .references(() => canonicalTracks.id, { onDelete: 'cascade' }),
    platform: platform('platform').notNull(),
    externalId: text('external_id').notNull(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.platform, t.canonicalTrackId] }),
    index('mapping_votes_track_idx').on(t.platform, t.canonicalTrackId, t.externalId),
  ],
);

/**
 * Normalized "artist|title" spellings that resolve to a canonical track. Several spellings
 * (周杰倫|晴天, jay chou|晴天) can point at one track; this is the mapping table's exact-key lookup.
 */
export const trackAliases = pgTable('track_aliases', {
  aliasKey: text('alias_key').primaryKey(),
  canonicalTrackId: uuid('canonical_track_id')
    .notNull()
    .references(() => canonicalTracks.id, { onDelete: 'cascade' }),
  createdAt: createdAt(),
});

/** Cost and cache record of every AI call; also the basis for the daily budget */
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
