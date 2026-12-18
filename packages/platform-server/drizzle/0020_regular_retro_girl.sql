ALTER TABLE "nb_projects"
ADD COLUMN IF NOT EXISTS "purged_at" timestamp
with
    time zone;