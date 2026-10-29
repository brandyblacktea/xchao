CREATE TABLE "conversation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"save_id" uuid NOT NULL,
	"kind" text DEFAULT 'direct' NOT NULL,
	"character_id" text NOT NULL,
	"character_name" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"summon_no" integer DEFAULT 1 NOT NULL,
	"version" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_kind_check" CHECK ("conversation"."kind" in ('direct','meeting')),
	CONSTRAINT "conversation_status_check" CHECK ("conversation"."status" in ('active','closed')),
	CONSTRAINT "conversation_summon_check" CHECK ("conversation"."summon_no" >= 1)
);
--> statement-breakpoint
CREATE TABLE "message" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"save_id" uuid NOT NULL,
	"role" text NOT NULL,
	"character_id" text,
	"body" text DEFAULT '' NOT NULL,
	"seq" integer NOT NULL,
	"summon_no" integer NOT NULL,
	"round_no" integer NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_fingerprint" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"error" text,
	"generation_attempt" integer DEFAULT 0 NOT NULL,
	"generation_token" text,
	"lease_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "message_conversation_seq_key" UNIQUE("conversation_id","seq"),
	CONSTRAINT "message_role_check" CHECK ("message"."role" in ('player','character')),
	CONSTRAINT "message_status_check" CHECK ("message"."status" in ('pending','done','failed')),
	CONSTRAINT "message_seq_check" CHECK ("message"."seq" >= 1),
	CONSTRAINT "message_summon_check" CHECK ("message"."summon_no" >= 1 and "message"."round_no" >= 1),
	CONSTRAINT "message_generation_attempt_check" CHECK ("message"."generation_attempt" >= 0)
);
--> statement-breakpoint
ALTER TABLE "conversation" ADD CONSTRAINT "conversation_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation" ADD CONSTRAINT "conversation_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message" ADD CONSTRAINT "message_conversation_id_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message" ADD CONSTRAINT "message_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message" ADD CONSTRAINT "message_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_direct_key" ON "conversation" USING btree ("save_id","character_id") WHERE "conversation"."kind" = 'direct';--> statement-breakpoint
CREATE INDEX "conversation_user_idx" ON "conversation" USING btree ("user_id","save_id","kind");--> statement-breakpoint
CREATE UNIQUE INDEX "message_player_idem_key" ON "message" USING btree ("conversation_id","idempotency_key") WHERE "message"."role" = 'player';--> statement-breakpoint
CREATE INDEX "message_conversation_idx" ON "message" USING btree ("conversation_id","seq");--> statement-breakpoint
CREATE INDEX "message_user_save_idx" ON "message" USING btree ("user_id","save_id");