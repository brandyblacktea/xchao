CREATE TABLE "app_user" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"display_name" text,
	"role" text DEFAULT 'player' NOT NULL,
	"allowed" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_user_email_unique" UNIQUE("email"),
	CONSTRAINT "app_user_role_check" CHECK ("app_user"."role" in ('player','admin'))
);
--> statement-breakpoint
CREATE TABLE "event_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"save_id" uuid NOT NULL,
	"seq" bigint NOT NULL,
	"turn" integer NOT NULL,
	"kind" text NOT NULL,
	"line" text NOT NULL,
	"res" jsonb,
	"edict_text" text,
	"actor" text,
	"report" text,
	"report_src" text,
	"voided" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "event_log_save_seq_key" UNIQUE("save_id","seq"),
	CONSTRAINT "event_log_report_src_check" CHECK ("event_log"."report_src" is null or "event_log"."report_src" in ('model','template','none'))
);
--> statement-breakpoint
CREATE TABLE "idempotency" (
	"key" text PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"response" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inbox_item" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"save_id" uuid NOT NULL,
	"to_name" text NOT NULL,
	"lvl" smallint NOT NULL,
	"kind" text NOT NULL,
	"ref_id" text,
	"text" text NOT NULL,
	"cc_silijian" boolean DEFAULT false NOT NULL,
	"turn" integer NOT NULL,
	"woke_at" timestamp with time zone,
	"read_at" timestamp with time zone,
	"voided" boolean DEFAULT false NOT NULL,
	CONSTRAINT "inbox_lvl_check" CHECK ("inbox_item"."lvl" between 0 and 3)
);
--> statement-breakpoint
CREATE TABLE "llm_usage" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"save_id" uuid,
	"user_id" uuid,
	"stage" text NOT NULL,
	"model" text NOT NULL,
	"tokens_in" integer DEFAULT 0 NOT NULL,
	"tokens_out" integer DEFAULT 0 NOT NULL,
	"cost_usd" numeric(10, 6) DEFAULT '0' NOT NULL,
	"ms" integer,
	"ok" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memorial" (
	"id" text NOT NULL,
	"save_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"author" text NOT NULL,
	"status" text NOT NULL,
	"body" text,
	"cmd" jsonb,
	"piao" text,
	"pihong" text,
	"due" integer,
	"merged_into" text,
	"turn_in" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memorial_save_id_id_pk" PRIMARY KEY("save_id","id"),
	CONSTRAINT "memorial_status_check" CHECK ("memorial"."status" in ('queued','piao','pihong','liuzhong','throne','approved','rejected','expired','merged'))
);
--> statement-breakpoint
CREATE TABLE "model" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider_id" uuid NOT NULL,
	"model_id" text NOT NULL,
	"label" text,
	"caps" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"context_len" integer,
	"price_in" numeric(10, 6),
	"price_out" numeric(10, 6),
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_provider_model_key" UNIQUE("provider_id","model_id")
);
--> statement-breakpoint
CREATE TABLE "npc_card" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"save_id" uuid,
	"name" text NOT NULL,
	"persona" text,
	"voice" text,
	"self_ref" text,
	"examples" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"tts" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "npc_card_save_name_key" UNIQUE("save_id","name")
);
--> statement-breakpoint
CREATE TABLE "npc_memory" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"save_id" uuid NOT NULL,
	"name" text NOT NULL,
	"turn_from" integer NOT NULL,
	"turn_to" integer NOT NULL,
	"summary" text NOT NULL,
	"voided" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "open_cache" (
	"save_id" uuid NOT NULL,
	"key" char(16) NOT NULL,
	"plan" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "open_cache_save_id_key_pk" PRIMARY KEY("save_id","key")
);
--> statement-breakpoint
CREATE TABLE "provider" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" text DEFAULT 'openai-compatible' NOT NULL,
	"base_url" text NOT NULL,
	"api_key_encrypted" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provider_name_unique" UNIQUE("name"),
	CONSTRAINT "provider_kind_check" CHECK ("provider"."kind" = 'openai-compatible')
);
--> statement-breakpoint
CREATE TABLE "save" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"rules_version" text NOT NULL,
	"version" bigint DEFAULT 0 NOT NULL,
	"auto_on" boolean DEFAULT false NOT NULL,
	"last_kind" text,
	"llm_budget_usd" numeric(8, 4) DEFAULT '0.20' NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "snapshot" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"save_id" uuid NOT NULL,
	"turn" integer NOT NULL,
	"kind" text NOT NULL,
	"world_text" text NOT NULL,
	"abm_ref" text,
	"event_seq" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "snapshot_kind_check" CHECK ("snapshot"."kind" in ('act','open','tick','book','admin','import'))
);
--> statement-breakpoint
CREATE TABLE "task_route" (
	"task_key" text PRIMARY KEY NOT NULL,
	"primary_model_id" uuid,
	"fallback_model_id" uuid,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tick_run" (
	"save_id" uuid NOT NULL,
	"slot" text NOT NULL,
	"status" text NOT NULL,
	"turn_from" integer,
	"turn_to" integer,
	"woke" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tick_run_save_id_slot_pk" PRIMARY KEY("save_id","slot"),
	CONSTRAINT "tick_run_status_check" CHECK ("tick_run"."status" in ('running','done','skip_edict','missed','error'))
);
--> statement-breakpoint
CREATE TABLE "turn_snapshot" (
	"save_id" uuid NOT NULL,
	"turn" integer NOT NULL,
	"tc" numeric(10, 1),
	"nt" numeric(10, 1),
	"grain" numeric(10, 1),
	"minxin" smallint,
	"beilu" smallint,
	"wokou" smallint,
	"dang" smallint,
	"prov" jsonb,
	"fac" jsonb,
	"loy" jsonb,
	"soc" jsonb,
	"voided" boolean DEFAULT false NOT NULL,
	CONSTRAINT "turn_snapshot_save_id_turn_pk" PRIMARY KEY("save_id","turn")
);
--> statement-breakpoint
CREATE TABLE "world_state" (
	"save_id" uuid PRIMARY KEY NOT NULL,
	"turn" integer NOT NULL,
	"date_label" text NOT NULL,
	"world_text" text NOT NULL,
	"world_json" jsonb NOT NULL,
	"abm_ref" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "event_log" ADD CONSTRAINT "event_log_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_item" ADD CONSTRAINT "inbox_item_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_usage" ADD CONSTRAINT "llm_usage_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_usage" ADD CONSTRAINT "llm_usage_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memorial" ADD CONSTRAINT "memorial_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model" ADD CONSTRAINT "model_provider_id_provider_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."provider"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "npc_card" ADD CONSTRAINT "npc_card_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "npc_memory" ADD CONSTRAINT "npc_memory_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "open_cache" ADD CONSTRAINT "open_cache_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "save" ADD CONSTRAINT "save_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "snapshot" ADD CONSTRAINT "snapshot_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_route" ADD CONSTRAINT "task_route_primary_model_id_model_id_fk" FOREIGN KEY ("primary_model_id") REFERENCES "public"."model"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_route" ADD CONSTRAINT "task_route_fallback_model_id_model_id_fk" FOREIGN KEY ("fallback_model_id") REFERENCES "public"."model"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tick_run" ADD CONSTRAINT "tick_run_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "turn_snapshot" ADD CONSTRAINT "turn_snapshot_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "world_state" ADD CONSTRAINT "world_state_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "event_log_turn_idx" ON "event_log" USING btree ("save_id","turn");--> statement-breakpoint
CREATE INDEX "inbox_to_idx" ON "inbox_item" USING btree ("save_id","to_name","read_at");--> statement-breakpoint
CREATE INDEX "llm_usage_day_idx" ON "llm_usage" USING btree ("save_id","created_at");--> statement-breakpoint
CREATE INDEX "memorial_status_idx" ON "memorial" USING btree ("save_id","status");--> statement-breakpoint
CREATE INDEX "npc_memory_idx" ON "npc_memory" USING btree ("save_id","name","turn_to");--> statement-breakpoint
CREATE INDEX "save_user_idx" ON "save" USING btree ("user_id") WHERE "save"."archived" = false;--> statement-breakpoint
CREATE INDEX "save_auto_idx" ON "save" USING btree ("auto_on") WHERE "save"."auto_on" = true and "save"."archived" = false;--> statement-breakpoint
CREATE INDEX "snapshot_save_idx" ON "snapshot" USING btree ("save_id","id");