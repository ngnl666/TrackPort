ALTER TYPE "public"."match_source" ADD VALUE 'playlist';--> statement-breakpoint
ALTER TABLE "job_tracks" ADD COLUMN "source_video_id" text;