CREATE TABLE "meeting_participant" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"meeting_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"save_id" uuid NOT NULL,
	"character_id" text NOT NULL,
	"character_name" text NOT NULL,
	"posts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"org_revision" integer,
	"status" text DEFAULT 'joined' NOT NULL,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL,
	"left_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "meeting_participant_meeting_character_key" UNIQUE("meeting_id","character_id"),
	CONSTRAINT "meeting_participant_status_check" CHECK ("meeting_participant"."status" in ('joined','left'))
);
--> statement-breakpoint
CREATE TABLE "meeting_round" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"meeting_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"save_id" uuid NOT NULL,
	"round_no" integer NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"queue" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"cursor" integer DEFAULT 0 NOT NULL,
	"max_calls" integer DEFAULT 0 NOT NULL,
	"generation_epoch" integer DEFAULT 0 NOT NULL,
	"generation_token" text,
	"generation_message_id" uuid,
	"lease_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "meeting_round_meeting_round_key" UNIQUE("meeting_id","round_no"),
	CONSTRAINT "meeting_round_status_check" CHECK ("meeting_round"."status" in ('running','generating','paused','done','failed','canceled')),
	CONSTRAINT "meeting_round_cursor_check" CHECK ("meeting_round"."cursor" >= 0 and "meeting_round"."max_calls" >= 0),
	CONSTRAINT "meeting_round_round_check" CHECK ("meeting_round"."round_no" >= 1),
	CONSTRAINT "meeting_round_generation_epoch_check" CHECK ("meeting_round"."generation_epoch" >= 0)
);
--> statement-breakpoint
CREATE TABLE "meeting_summary" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"meeting_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"save_id" uuid NOT NULL,
	"source_message_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"source_seq" integer DEFAULT 0 NOT NULL,
	"opinions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"disagreements" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"todos" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"candidates" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"model" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "meeting_summary_meeting_key" UNIQUE("meeting_id")
);
--> statement-breakpoint
CREATE TABLE "resolution_draft" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"meeting_id" uuid NOT NULL,
	"summary_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"save_id" uuid NOT NULL,
	"candidate_id" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"source_message_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"version" bigint NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "resolution_draft_meeting_candidate_key" UNIQUE("meeting_id","candidate_id"),
	CONSTRAINT "resolution_draft_status_check" CHECK ("resolution_draft"."status" = 'pending')
);
--> statement-breakpoint
ALTER TABLE "conversation" DROP CONSTRAINT "conversation_status_check";--> statement-breakpoint
ALTER TABLE "conversation" ALTER COLUMN "character_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "conversation" ALTER COLUMN "character_name" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "conversation" ADD COLUMN "title" text;--> statement-breakpoint
ALTER TABLE "conversation" ADD COLUMN "agenda" text;--> statement-breakpoint
ALTER TABLE "conversation" ADD COLUMN "org_revision" integer;--> statement-breakpoint
ALTER TABLE "meeting_participant" ADD CONSTRAINT "meeting_participant_meeting_id_conversation_id_fk" FOREIGN KEY ("meeting_id") REFERENCES "public"."conversation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_participant" ADD CONSTRAINT "meeting_participant_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_participant" ADD CONSTRAINT "meeting_participant_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_round" ADD CONSTRAINT "meeting_round_meeting_id_conversation_id_fk" FOREIGN KEY ("meeting_id") REFERENCES "public"."conversation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_round" ADD CONSTRAINT "meeting_round_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_round" ADD CONSTRAINT "meeting_round_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_summary" ADD CONSTRAINT "meeting_summary_meeting_id_conversation_id_fk" FOREIGN KEY ("meeting_id") REFERENCES "public"."conversation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_summary" ADD CONSTRAINT "meeting_summary_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_summary" ADD CONSTRAINT "meeting_summary_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resolution_draft" ADD CONSTRAINT "resolution_draft_meeting_id_conversation_id_fk" FOREIGN KEY ("meeting_id") REFERENCES "public"."conversation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resolution_draft" ADD CONSTRAINT "resolution_draft_summary_id_meeting_summary_id_fk" FOREIGN KEY ("summary_id") REFERENCES "public"."meeting_summary"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resolution_draft" ADD CONSTRAINT "resolution_draft_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resolution_draft" ADD CONSTRAINT "resolution_draft_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "meeting_participant_user_idx" ON "meeting_participant" USING btree ("user_id","save_id");--> statement-breakpoint
CREATE INDEX "meeting_round_user_idx" ON "meeting_round" USING btree ("user_id","save_id");--> statement-breakpoint
CREATE INDEX "meeting_summary_user_idx" ON "meeting_summary" USING btree ("user_id","save_id");--> statement-breakpoint
CREATE INDEX "resolution_draft_user_idx" ON "resolution_draft" USING btree ("user_id","save_id");--> statement-breakpoint
ALTER TABLE "conversation" ADD CONSTRAINT "conversation_identity_check" CHECK (("conversation"."kind" = 'direct' and "conversation"."character_id" is not null and "conversation"."character_name" is not null) or ("conversation"."kind" = 'meeting' and "conversation"."title" is not null));--> statement-breakpoint
ALTER TABLE "conversation" ADD CONSTRAINT "conversation_status_check" CHECK ("conversation"."status" in ('active','paused','ended','canceled','closed'));