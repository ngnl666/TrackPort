CREATE TABLE "mapping_votes" (
	"user_id" uuid NOT NULL,
	"canonical_track_id" uuid NOT NULL,
	"platform" "platform" NOT NULL,
	"external_id" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mapping_votes_user_id_platform_canonical_track_id_pk" PRIMARY KEY("user_id","platform","canonical_track_id")
);
--> statement-breakpoint
ALTER TABLE "conversion_jobs" ADD COLUMN "exported_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "conversion_jobs" ADD COLUMN "export_error" text;--> statement-breakpoint
ALTER TABLE "mapping_votes" ADD CONSTRAINT "mapping_votes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mapping_votes" ADD CONSTRAINT "mapping_votes_canonical_track_id_canonical_tracks_id_fk" FOREIGN KEY ("canonical_track_id") REFERENCES "public"."canonical_tracks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mapping_votes_track_idx" ON "mapping_votes" USING btree ("platform","canonical_track_id","external_id");