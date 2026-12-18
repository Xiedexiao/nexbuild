CREATE TABLE "nb_message_images" (
	"id" uuid PRIMARY KEY NOT NULL,
	"message_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"turn_id" uuid,
	"mime_type" text NOT NULL,
	"data_base64" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "nb_message_images" ADD CONSTRAINT "nb_message_images_message_id_nb_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."nb_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nb_message_images" ADD CONSTRAINT "nb_message_images_conversation_id_nb_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."nb_conversations"("id") ON DELETE no action ON UPDATE no action;