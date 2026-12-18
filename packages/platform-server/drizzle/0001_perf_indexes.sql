-- Custom migration: secondary indexes for hot query paths.
-- Column structure stays identical to the frozen platform-shared schema; indexes are additive.
CREATE INDEX IF NOT EXISTS "nb_projects_owner_idx" ON "nb_projects" ("owner_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nb_conversations_project_idx" ON "nb_conversations" ("project_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nb_messages_conversation_idx" ON "nb_messages" ("conversation_id", "sequence");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nb_turns_conversation_state_idx" ON "nb_turns" ("conversation_id", "state");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nb_turns_state_idx" ON "nb_turns" ("state");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nb_interactions_conversation_idx" ON "nb_interactions" ("conversation_id", "state");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nb_models_provider_idx" ON "nb_models" ("provider_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nb_releases_project_idx" ON "nb_releases" ("project_id", "release_seq");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nb_previews_project_idx" ON "nb_previews" ("project_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nb_token_usage_created_idx" ON "nb_token_usage" ("created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nb_audit_action_idx" ON "nb_audit" ("action");
