ALTER TABLE "canonical_tracks" ADD COLUMN "release_group_mbid" text;--> statement-breakpoint
ALTER TABLE "conversion_jobs" ADD COLUMN "share_slug" text;--> statement-breakpoint
ALTER TABLE "job_tracks" ADD COLUMN "included" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "job_tracks" ADD COLUMN "playlist_order" integer;--> statement-breakpoint
ALTER TABLE "conversion_jobs" ADD CONSTRAINT "conversion_jobs_share_slug_unique" UNIQUE("share_slug");