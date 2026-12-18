CREATE TABLE IF NOT EXISTS "nb_generation_outcomes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"turn_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"template_key" text,
	"template_version" integer,
	"model_id" text,
	"provider" text,
	"prompt_digest" text,
	"artifact_refs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"skeleton_key" text,
	"state" text NOT NULL,
	"failure_code" text,
	"failure_signature" text,
	"validation_kind" text,
	"build_gate_status" text DEFAULT 'skipped' NOT NULL,
	"repair_rounds" integer DEFAULT 0 NOT NULL,
	"build_signature" text,
	"smoke_status" text DEFAULT 'pending' NOT NULL,
	"smoke_signatures" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"duration_ms" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "nb_generation_outcomes_turn" ON "nb_generation_outcomes" USING btree ("turn_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "nb_generation_outcomes_project_turn" ON "nb_generation_outcomes" USING btree ("project_id","turn_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "nb_artifact_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"version" integer NOT NULL,
	"content_hash" text NOT NULL,
	"content" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"source" text DEFAULT 'manual' NOT NULL,
	"note" text,
	"created_by" uuid REFERENCES "nb_users"("id"),
	"metrics" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "nb_artifact_versions_kind_version" ON "nb_artifact_versions" USING btree ("kind","version");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "nb_artifact_pointers" (
	"kind" text PRIMARY KEY NOT NULL,
	"artifact_id" uuid NOT NULL REFERENCES "nb_artifact_versions"("id"),
	"candidate_artifact_id" uuid REFERENCES "nb_artifact_versions"("id"),
	"canary_percent" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "nb_rsi_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"requested_by" uuid REFERENCES "nb_users"("id"),
	"days" integer DEFAULT 7 NOT NULL,
	"cluster_count" integer DEFAULT 0 NOT NULL,
	"summary" text,
	"clusters" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"proposal" jsonb,
	"eval_report" jsonb,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
