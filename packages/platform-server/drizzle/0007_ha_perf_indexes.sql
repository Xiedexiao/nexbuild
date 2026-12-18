-- Custom migration: secondary indexes for the hot paths 0001_perf_indexes.sql missed.
-- Column structure stays identical to the frozen platform-shared schema; indexes are additive and
-- idempotent so a partially applied migration can be re-run safely.
--
-- Every entry below is backed by a query that currently plans as a sequential scan on a table that
-- grows without bound. Two partial indexes are deliberately narrow: they exclude the rows the query
-- can never match, which keeps them small on append-only tables (nb_turns, nb_releases) and therefore
-- cheap to maintain on the write path.
CREATE INDEX IF NOT EXISTS "nb_audit_created_idx" ON "nb_audit" ("created_at" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nb_audit_actor_created_idx" ON "nb_audit" ("actor_id", "created_at" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nb_audit_resource_idx" ON "nb_audit" ("resource_type", "resource_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nb_token_usage_user_created_idx" ON "nb_token_usage" ("user_id", "created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nb_token_usage_turn_idx" ON "nb_token_usage" ("turn_id");--> statement-breakpoint
-- Quota gate (assertTurnQuota) runs on EVERY message send and filters finished_at IS NULL, which
-- nb_turns_state_idx cannot narrow: 'completed' rows vastly outnumber the live ones.
CREATE INDEX IF NOT EXISTS "nb_turns_active_idx" ON "nb_turns" ("conversation_id") WHERE "finished_at" IS NULL;--> statement-breakpoint
-- /apps/{slug}/* resolves the active release on every static asset request of a published app.
CREATE INDEX IF NOT EXISTS "nb_releases_active_idx" ON "nb_releases" ("project_id", "published_at" DESC) WHERE "state" = 'active';--> statement-breakpoint
-- /gallery is anonymous and unauthenticated: it must not be a full scan an attacker can repeat.
CREATE INDEX IF NOT EXISTS "nb_projects_gallery_idx" ON "nb_projects" ("visibility", "status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nb_deployments_state_idx" ON "nb_deployments" ("desired_state", "observed_state");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nb_deployments_node_idx" ON "nb_deployments" ("node_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nb_deployment_operations_deployment_idx" ON "nb_deployment_operations" ("deployment_id", "state");--> statement-breakpoint
-- Worker sweeps: idle-preview timeout scans state='ready' by heartbeat age, the stuck-preview sweep
-- scans state='starting'.
CREATE INDEX IF NOT EXISTS "nb_previews_state_heartbeat_idx" ON "nb_previews" ("state", "last_heartbeat_at");
