CREATE TABLE "nb_mcp_servers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"transport" text DEFAULT 'stdio' NOT NULL,
	"command" text,
	"args_json" text,
	"env_json" text,
	"url" text,
	"headers_json" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "nb_mcp_servers_name_unique" UNIQUE("name")
);
--> statement-breakpoint
ALTER TABLE "nb_mcp_servers" ADD CONSTRAINT "nb_mcp_servers_created_by_nb_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."nb_users"("id") ON DELETE no action ON UPDATE no action;