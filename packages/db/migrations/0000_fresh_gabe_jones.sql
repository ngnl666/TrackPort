CREATE TYPE "public"."cache_layer" AS ENUM('none', 'mapping', 'semantic', 'exact_image');--> statement-breakpoint
CREATE TYPE "public"."decided_by" AS ENUM('rule', 'llm', 'user');--> statement-breakpoint
CREATE TYPE "public"."job_status" AS ENUM('queued', 'parsing', 'matching', 'reviewing', 'exporting', 'done', 'failed');--> statement-breakpoint
CREATE TYPE "public"."llm_purpose" AS ENUM('parse_text', 'parse_image', 'judge');--> statement-breakpoint
CREATE TYPE "public"."oauth_provider" AS ENUM('google', 'spotify');--> statement-breakpoint
CREATE TYPE "public"."platform" AS ENUM('youtube', 'spotify');--> statement-breakpoint
CREATE TYPE "public"."source_type" AS ENUM('text', 'screenshot', 'youtube_playlist');--> statement-breakpoint
CREATE TYPE "public"."track_status" AS ENUM('pending', 'matched', 'needs_review', 'skipped', 'failed');--> statement-breakpoint
CREATE TYPE "public"."user_role" AS ENUM('admin', 'user');--> statement-breakpoint
CREATE TABLE "canonical_tracks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"mbid" text,
	"isrc" text,
	"artist" text NOT NULL,
	"title" text NOT NULL,
	"duration_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "canonical_tracks_mbid_unique" UNIQUE("mbid")
);
--> statement-breakpoint
CREATE TABLE "conversion_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"source_type" "source_type" NOT NULL,
	"source_payload" jsonb NOT NULL,
	"target_platform" "platform" NOT NULL,
	"status" "job_status" DEFAULT 'queued' NOT NULL,
	"target_playlist_id" text,
	"idempotency_key" text NOT NULL,
	"quota_refunded" boolean DEFAULT false NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversion_jobs_user_idempotency_uq" UNIQUE("user_id","idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "job_tracks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"raw_text" text NOT NULL,
	"artist" text,
	"title" text,
	"version" text,
	"parse_confidence" real,
	"status" "track_status" DEFAULT 'pending' NOT NULL,
	"selected_candidate_id" uuid,
	CONSTRAINT "job_tracks_job_position_uq" UNIQUE("job_id","position")
);
--> statement-breakpoint
CREATE TABLE "llm_calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_id" uuid,
	"user_id" uuid,
	"purpose" "llm_purpose" NOT NULL,
	"model" text NOT NULL,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"cost_usd" numeric(12, 6) DEFAULT '0' NOT NULL,
	"cache_layer" "cache_layer" DEFAULT 'none' NOT NULL,
	"latency_ms" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" "oauth_provider" NOT NULL,
	"provider_account_id" text NOT NULL,
	"access_token_enc" text,
	"refresh_token_enc" text,
	"scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "oauth_accounts_user_provider_uq" UNIQUE("user_id","provider")
);
--> statement-breakpoint
CREATE TABLE "platform_mappings" (
	"canonical_track_id" uuid NOT NULL,
	"platform" "platform" NOT NULL,
	"external_id" text NOT NULL,
	"confidence" real NOT NULL,
	"source" "decided_by" NOT NULL,
	"confirmed_count" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_mappings_platform_canonical_track_id_pk" PRIMARY KEY("platform","canonical_track_id")
);
--> statement-breakpoint
CREATE TABLE "track_candidates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_track_id" uuid NOT NULL,
	"provider" "platform" NOT NULL,
	"external_id" text NOT NULL,
	"title" text NOT NULL,
	"artist" text,
	"duration_ms" integer,
	"score" real NOT NULL,
	"decided_by" "decided_by"
);
--> statement-breakpoint
CREATE TABLE "usage_counters" (
	"user_id" uuid NOT NULL,
	"period" text NOT NULL,
	"jobs_used" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "usage_counters_user_id_period_pk" PRIMARY KEY("user_id","period")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"google_sub" text NOT NULL,
	"email" text NOT NULL,
	"name" text,
	"avatar_url" text,
	"role" "user_role" DEFAULT 'user' NOT NULL,
	"job_quota" integer DEFAULT 10 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_google_sub_unique" UNIQUE("google_sub")
);
--> statement-breakpoint
ALTER TABLE "conversion_jobs" ADD CONSTRAINT "conversion_jobs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_tracks" ADD CONSTRAINT "job_tracks_job_id_conversion_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."conversion_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_calls" ADD CONSTRAINT "llm_calls_job_id_conversion_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."conversion_jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_calls" ADD CONSTRAINT "llm_calls_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_accounts" ADD CONSTRAINT "oauth_accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_mappings" ADD CONSTRAINT "platform_mappings_canonical_track_id_canonical_tracks_id_fk" FOREIGN KEY ("canonical_track_id") REFERENCES "public"."canonical_tracks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "track_candidates" ADD CONSTRAINT "track_candidates_job_track_id_job_tracks_id_fk" FOREIGN KEY ("job_track_id") REFERENCES "public"."job_tracks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_counters" ADD CONSTRAINT "usage_counters_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "canonical_tracks_isrc_idx" ON "canonical_tracks" USING btree ("isrc");--> statement-breakpoint
CREATE INDEX "conversion_jobs_user_created_idx" ON "conversion_jobs" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "llm_calls_created_idx" ON "llm_calls" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "track_candidates_job_track_idx" ON "track_candidates" USING btree ("job_track_id");