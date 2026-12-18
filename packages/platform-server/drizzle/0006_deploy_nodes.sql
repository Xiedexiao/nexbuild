CREATE TABLE "nb_deploy_nodes" (
	"id" text PRIMARY KEY NOT NULL,
	"api_url" text NOT NULL,
	"deployer_url" text NOT NULL,
	"status" text DEFAULT 'online' NOT NULL,
	"capacity" integer,
	"active_deployments" integer DEFAULT 0 NOT NULL,
	"last_heartbeat_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "nb_deployments" ADD COLUMN "node_id" text;--> statement-breakpoint
ALTER TABLE "nb_previews" ADD COLUMN "node_id" text;