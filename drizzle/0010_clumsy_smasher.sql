CREATE TABLE "user_chat_setting" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"length" text DEFAULT '适中' NOT NULL,
	"history_limit" integer DEFAULT 24 NOT NULL,
	"tone" text DEFAULT '平衡' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_chat_setting_length_check" CHECK ("user_chat_setting"."length" in ('简短','适中','详尽')),
	CONSTRAINT "user_chat_setting_history_limit_check" CHECK ("user_chat_setting"."history_limit" in (12,24,40)),
	CONSTRAINT "user_chat_setting_tone_check" CHECK ("user_chat_setting"."tone" in ('稳重','平衡','多变'))
);
--> statement-breakpoint
ALTER TABLE "npc_card" ADD COLUMN "scale" text;--> statement-breakpoint
ALTER TABLE "npc_card" ADD COLUMN "scale_note" text;--> statement-breakpoint
ALTER TABLE "user_chat_setting" ADD CONSTRAINT "user_chat_setting_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "npc_card" ADD CONSTRAINT "npc_card_scale_check" CHECK ("npc_card"."scale" is null or "npc_card"."scale" in ('庄重','含蓄','亲密','自定义'));--> statement-breakpoint
ALTER TABLE "npc_card" ADD CONSTRAINT "npc_card_scale_note_check" CHECK ("npc_card"."scale_note" is null or char_length("npc_card"."scale_note") <= 300);