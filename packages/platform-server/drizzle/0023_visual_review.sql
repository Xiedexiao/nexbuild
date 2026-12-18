ALTER TABLE "nb_generation_outcomes"
ADD COLUMN IF NOT EXISTS "ui_score" double precision;
--> statement-breakpoint
ALTER TABLE "nb_generation_outcomes"
ADD COLUMN IF NOT EXISTS "ui_issues" jsonb DEFAULT '[]'::jsonb NOT NULL;
