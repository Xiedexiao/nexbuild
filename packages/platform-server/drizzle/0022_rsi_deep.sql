ALTER TABLE "nb_generation_outcomes"
ADD COLUMN IF NOT EXISTS "client_error_signatures" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE "nb_generation_outcomes"
ADD COLUMN IF NOT EXISTS "tool_failures" jsonb DEFAULT '{}'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE "nb_generation_outcomes"
ADD COLUMN IF NOT EXISTS "retry_count" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "nb_generation_outcomes"
ADD COLUMN IF NOT EXISTS "fallback_model_id" text;
--> statement-breakpoint
ALTER TABLE "nb_generation_outcomes"
ADD COLUMN IF NOT EXISTS "validation_repairs" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "nb_generation_outcomes"
ADD COLUMN IF NOT EXISTS "verifier_findings" jsonb DEFAULT '[]'::jsonb NOT NULL;
