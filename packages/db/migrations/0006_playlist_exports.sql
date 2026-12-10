CREATE TABLE "playlist_exports" (
	"job_id" uuid NOT NULL,
	"platform" "platform" NOT NULL,
	"playlist_id" text,
	"exported_at" timestamp with time zone,
	"error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "playlist_exports_job_id_platform_pk" PRIMARY KEY("job_id","platform")
);
--> statement-breakpoint
ALTER TABLE "playlist_exports" ADD CONSTRAINT "playlist_exports_job_id_conversion_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."conversion_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Hand-written: keep the YouTube exports made before this table existed
INSERT INTO "playlist_exports" ("job_id", "platform", "playlist_id", "exported_at", "error")
SELECT "id", 'youtube', "target_playlist_id", "exported_at", "export_error"
FROM "conversion_jobs"
WHERE "target_playlist_id" IS NOT NULL OR "export_error" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "conversion_jobs" DROP COLUMN "target_playlist_id";--> statement-breakpoint
ALTER TABLE "conversion_jobs" DROP COLUMN "exported_at";--> statement-breakpoint
ALTER TABLE "conversion_jobs" DROP COLUMN "export_error";