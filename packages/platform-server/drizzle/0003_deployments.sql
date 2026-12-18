-- v3 deployment management: nb_deployments (one managed Docker deployment per project, control-plane
-- desired_state vs deployer-written observed_state) and nb_deployment_operations (async command
-- record: queued -> running -> succeeded|failed). Generated from the FROZEN shared schema by
-- drizzle-kit (0003_deployments) and then made additive + idempotent like 0002, so a database that
-- already carries these tables (or a partially applied run) converges without error. Foreign keys
-- are declared inline so the whole table statement is a single IF NOT EXISTS no-op on re-run.
CREATE TABLE IF NOT EXISTS "nb_deployments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"desired_state" text DEFAULT 'offline' NOT NULL,
	"observed_state" text DEFAULT 'unknown' NOT NULL,
	"active_release_id" uuid,
	"observed_release_id" uuid,
	"container_id" text,
	"container_name" text,
	"image_ref" text,
	"image_digest" text,
	"network_name" text,
	"network_alias" text,
	"volume_name" text,
	"health" text DEFAULT 'none' NOT NULL,
	"last_error" text,
	"restart_count" integer DEFAULT 0 NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	"last_reconciled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "nb_deployments_project_id_unique" UNIQUE("project_id"),
	CONSTRAINT "nb_deployments_project_id_nb_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."nb_projects"("id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "nb_deployment_operations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"deployment_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"release_id" uuid,
	"action" text NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"idempotency_key" text,
	"requested_by" uuid,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"result" jsonb,
	"error" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "nb_deployment_operations_deployment_id_nb_deployments_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."nb_deployments"("id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "nb_deployment_operations_project_id_nb_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."nb_projects"("id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "nb_deployment_operations_requested_by_nb_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."nb_users"("id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nb_deployments_state_idx" ON "nb_deployments" ("desired_state", "observed_state");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nb_deployment_operations_deployment_created_idx" ON "nb_deployment_operations" ("deployment_id", "created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nb_deployment_operations_inflight_idx" ON "nb_deployment_operations" ("deployment_id", "state") WHERE "state" IN ('queued', 'running');
