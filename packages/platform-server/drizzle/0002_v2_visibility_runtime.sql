-- v2 feature-completion columns (F4 visibility/gallery, F6 conversation branches, F7 runtime ops).
-- Additive + idempotent: every statement is safe to re-run, so a DB created by the v1 migrations
-- (0000/0001) and a freshly migrated DB converge on the same structure. nb_releases.runtime_port
-- already existed as a v1 reserved column and is intentionally absent here.
ALTER TABLE "nb_conversations" ADD COLUMN IF NOT EXISTS "source_conversation_id" uuid;--> statement-breakpoint
ALTER TABLE "nb_conversations" ADD COLUMN IF NOT EXISTS "copied_from_sequence" integer;--> statement-breakpoint
ALTER TABLE "nb_conversations" ADD COLUMN IF NOT EXISTS "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "nb_projects" ADD COLUMN IF NOT EXISTS "visibility" text DEFAULT 'private' NOT NULL;--> statement-breakpoint
ALTER TABLE "nb_projects" ADD COLUMN IF NOT EXISTS "published_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "nb_releases" ADD COLUMN IF NOT EXISTS "visibility" text DEFAULT 'private' NOT NULL;--> statement-breakpoint
ALTER TABLE "nb_releases" ADD COLUMN IF NOT EXISTS "runtime_state" text;--> statement-breakpoint
ALTER TABLE "nb_releases" ADD COLUMN IF NOT EXISTS "runtime_error" text;--> statement-breakpoint
ALTER TABLE "nb_releases" ADD COLUMN IF NOT EXISTS "runtime_pid" integer;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nb_projects_visibility_status_idx" ON "nb_projects" ("visibility", "status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nb_releases_runtime_state_idx" ON "nb_releases" ("runtime_state") WHERE "runtime_state" IS NOT NULL;
