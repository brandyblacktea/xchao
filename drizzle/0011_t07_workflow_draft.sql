CREATE TABLE "governance_workflow" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"save_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"source_type" text NOT NULL,
	"source_message_id" uuid,
	"intent_type" text DEFAULT 'oral_edict' NOT NULL,
	"title" text NOT NULL,
	"oracle_text" text NOT NULL,
	"action_payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"approved_payload_fp" text,
	"approved_org_revision" integer,
	"approved_by" text,
	"executed_version" bigint,
	"executed_ledger_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gov_workflow_source_type_check" CHECK ("governance_workflow"."source_type" in ('chat', 'meeting')),
	CONSTRAINT "gov_workflow_status_check" CHECK ("governance_workflow"."status" in ('draft', 'awaiting_review', 'approved', 'rejected', 'withdrawn'))
);
--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD CONSTRAINT "governance_workflow_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD CONSTRAINT "governance_workflow_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD CONSTRAINT "governance_workflow_source_message_id_message_id_fk" FOREIGN KEY ("source_message_id") REFERENCES "public"."message"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "gov_workflow_oral_decree_unique" ON "governance_workflow" USING btree ("save_id","source_message_id","intent_type") WHERE "governance_workflow"."source_message_id" is not null and "governance_workflow"."status" <> 'withdrawn';--> statement-breakpoint
CREATE INDEX "gov_workflow_save_status_idx" ON "governance_workflow" USING btree ("save_id","status");--> statement-breakpoint
CREATE INDEX "gov_workflow_user_save_idx" ON "governance_workflow" USING btree ("user_id","save_id");