ALTER TABLE "nb_previews" ADD COLUMN "smoke_status" text DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE "nb_previews" ADD COLUMN "smoke_errors" text;