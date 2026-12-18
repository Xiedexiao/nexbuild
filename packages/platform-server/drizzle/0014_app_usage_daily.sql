CREATE TABLE "nb_app_usage_daily" (
	"project_id" uuid NOT NULL,
	"day" text NOT NULL,
	"requests" integer DEFAULT 0 NOT NULL,
	"last_request_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "nb_app_usage_daily_project_id_day_pk" PRIMARY KEY("project_id","day")
);
--> statement-breakpoint
ALTER TABLE "nb_app_usage_daily" ADD CONSTRAINT "nb_app_usage_daily_project_id_nb_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."nb_projects"("id") ON DELETE no action ON UPDATE no action;