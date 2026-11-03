CREATE TABLE "workflow_source_root" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"save_id" uuid NOT NULL,
	"source_kind" text NOT NULL,
	"source_key" text NOT NULL,
	"source_version" bigint DEFAULT 1 NOT NULL,
	"source_fingerprint" text NOT NULL,
	"source_snapshot" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"current_workflow_id" uuid,
	"latest_workflow_id" uuid,
	"revision_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_source_root_kind_check" CHECK ("workflow_source_root"."source_kind" in ('single_message','summon','meeting_resolution')),
	CONSTRAINT "workflow_source_root_state_check" CHECK ("workflow_source_root"."state" in ('open','rejected','withdrawn','voided','approved','executed','source_deleted','conflict_frozen'))
);
--> statement-breakpoint
ALTER TABLE "workflow_source_root" ADD CONSTRAINT "workflow_source_root_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_source_root" ADD CONSTRAINT "workflow_source_root_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_source_root_identity_unique" ON "workflow_source_root" USING btree ("user_id","save_id","source_kind","source_key");--> statement-breakpoint
CREATE INDEX "workflow_source_root_save_idx" ON "workflow_source_root" USING btree ("save_id");--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD COLUMN "source_root_id" uuid;--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD COLUMN "revision_no" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD COLUMN "parent_workflow_id" uuid;--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD COLUMN "root_workflow_id" uuid;--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD COLUMN "protocol_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD COLUMN "route_mode" text;--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD COLUMN "parent_inherit_trust" text;--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD CONSTRAINT "governance_workflow_source_root_id_workflow_source_root_id_fk" FOREIGN KEY ("source_root_id") REFERENCES "public"."workflow_source_root"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD CONSTRAINT "governance_workflow_parent_workflow_id_governance_workflow_id_fk" FOREIGN KEY ("parent_workflow_id") REFERENCES "public"."governance_workflow"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD CONSTRAINT "governance_workflow_root_workflow_id_governance_workflow_id_fk" FOREIGN KEY ("root_workflow_id") REFERENCES "public"."governance_workflow"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD CONSTRAINT "gov_workflow_route_mode_check" CHECK ("governance_workflow"."route_mode" is null or "governance_workflow"."route_mode" in ('fast','drafter'));--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD CONSTRAINT "gov_workflow_parent_inherit_trust_check" CHECK ("governance_workflow"."parent_inherit_trust" is null or "governance_workflow"."parent_inherit_trust" = 'explicit_revision');--> statement-breakpoint
CREATE UNIQUE INDEX "gov_workflow_source_root_revision_unique" ON "governance_workflow" USING btree ("source_root_id","revision_no") WHERE "governance_workflow"."source_root_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "gov_workflow_parent_unique" ON "governance_workflow" USING btree ("parent_workflow_id") WHERE "governance_workflow"."parent_workflow_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "gov_workflow_p2_active_unique" ON "governance_workflow" USING btree ("source_root_id") WHERE "governance_workflow"."source_root_id" is not null and "governance_workflow"."protocol_version" = 2 and "governance_workflow"."status" not in ('rejected','withdrawn','voided');--> statement-breakpoint
DROP INDEX IF EXISTS "gov_workflow_oral_decree_unique";--> statement-breakpoint
DROP INDEX IF EXISTS "gov_workflow_summon_unique";
