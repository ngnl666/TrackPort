CREATE TYPE "public"."match_source" AS ENUM('mapping', 'search');--> statement-breakpoint
CREATE TABLE "track_aliases" (
	"alias_key" text PRIMARY KEY NOT NULL,
	"canonical_track_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "job_tracks" ADD COLUMN "canonical_track_id" uuid;--> statement-breakpoint
ALTER TABLE "job_tracks" ADD COLUMN "match_source" "match_source";--> statement-breakpoint
ALTER TABLE "track_aliases" ADD CONSTRAINT "track_aliases_canonical_track_id_canonical_tracks_id_fk" FOREIGN KEY ("canonical_track_id") REFERENCES "public"."canonical_tracks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_tracks" ADD CONSTRAINT "job_tracks_canonical_track_id_canonical_tracks_id_fk" FOREIGN KEY ("canonical_track_id") REFERENCES "public"."canonical_tracks"("id") ON DELETE set null ON UPDATE no action;