CREATE TABLE "director_note" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"save_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'unused' NOT NULL,
	"trigger_seq" integer NOT NULL,
	"used_at" timestamp with time zone,
	"voided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "director_note_status_check" CHECK ("director_note"."status" in ('unused','used','voided')),
	CONSTRAINT "director_note_trigger_seq_check" CHECK ("director_note"."trigger_seq" >= 1),
	CONSTRAINT "director_note_length_check" CHECK (char_length("director_note"."note") <= 120),
	CONSTRAINT "director_note_unused_nonempty_check" CHECK ("director_note"."status" <> 'unused' or char_length("director_note"."note") > 0)
);
--> statement-breakpoint
ALTER TABLE "user_chat_setting" ADD COLUMN "director_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "user_chat_setting" ADD COLUMN "director_every_n" integer DEFAULT 8 NOT NULL;--> statement-breakpoint
ALTER TABLE "director_note" ADD CONSTRAINT "director_note_conversation_id_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "director_note" ADD CONSTRAINT "director_note_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "director_note" ADD CONSTRAINT "director_note_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "director_note_one_unused_per_conversation" ON "director_note" USING btree ("conversation_id") WHERE "director_note"."status" = 'unused';--> statement-breakpoint
CREATE UNIQUE INDEX "director_note_conversation_trigger_key" ON "director_note" USING btree ("conversation_id","trigger_seq");--> statement-breakpoint
CREATE INDEX "director_note_lookup_idx" ON "director_note" USING btree ("conversation_id","save_id","user_id","status");--> statement-breakpoint
CREATE INDEX "director_note_user_idx" ON "director_note" USING btree ("user_id","status");--> statement-breakpoint
ALTER TABLE "user_chat_setting" ADD CONSTRAINT "user_chat_setting_director_every_n_check" CHECK ("user_chat_setting"."director_every_n" between 4 and 16);