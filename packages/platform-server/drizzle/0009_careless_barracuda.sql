CREATE TABLE "nb_code_snapshots" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"turn_id" uuid,
	"turn_index" integer NOT NULL,
	"storage_key" text NOT NULL,
	"bytes" bigint NOT NULL,
	"label" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "nb_previews" ADD COLUMN "snapshot_id" uuid;--> statement-breakpoint
ALTER TABLE "nb_code_snapshots" ADD CONSTRAINT "nb_code_snapshots_project_id_nb_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."nb_projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nb_previews" ADD CONSTRAINT "nb_previews_snapshot_id_nb_code_snapshots_id_fk" FOREIGN KEY ("snapshot_id") REFERENCES "public"."nb_code_snapshots"("id") ON DELETE no action ON UPDATE no action;