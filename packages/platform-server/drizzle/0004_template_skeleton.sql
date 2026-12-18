-- v4 full-stack skeleton template (specs/zhida/40-fullstack-template.md §3 server-1): nb_templates
-- gains skeleton_key (frozen shared schema). The worker seeds skeletons/{key}/ into an empty
-- workspace before the first turn; NULL keeps the engine building from scratch. Generated from the
-- FROZEN shared schema by drizzle-kit (0004_template_skeleton) and then made additive + idempotent
-- like 0002/0003, so a partially applied run or a DB that already carries the column converges
-- without error.
ALTER TABLE "nb_templates" ADD COLUMN IF NOT EXISTS "skeleton_key" text;
