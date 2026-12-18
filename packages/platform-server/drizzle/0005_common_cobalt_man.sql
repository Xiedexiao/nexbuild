ALTER TABLE "nb_releases" ADD COLUMN "review_note" text;--> statement-breakpoint
ALTER TABLE "nb_releases" ADD COLUMN "reviewed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "nb_releases" ADD COLUMN "reviewed_by" uuid;--> statement-breakpoint
ALTER TABLE "nb_releases" ADD CONSTRAINT "nb_releases_reviewed_by_nb_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."nb_users"("id") ON DELETE no action ON UPDATE no action;