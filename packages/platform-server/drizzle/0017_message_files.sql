CREATE TABLE "nb_message_files" (
	"id" uuid PRIMARY KEY NOT NULL,
	"message_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"turn_id" uuid,
	"file_name" text NOT NULL,
	"text_content" text NOT NULL,
	"bytes" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "nb_message_files" ADD CONSTRAINT "nb_message_files_message_id_nb_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."nb_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nb_message_files" ADD CONSTRAINT "nb_message_files_conversation_id_nb_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."nb_conversations"("id") ON DELETE no action ON UPDATE no action;