ALTER TABLE "governance_workflow" DROP CONSTRAINT "gov_workflow_source_mode_check";--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD CONSTRAINT "gov_workflow_source_mode_check" CHECK ("governance_workflow"."source_mode" in ('single_message', 'summon', 'meeting_resolution'));--> statement-breakpoint
ALTER TABLE "governance_workflow" DROP CONSTRAINT "gov_workflow_summon_context_check";--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD CONSTRAINT "gov_workflow_summon_context_check" CHECK ("governance_workflow"."source_mode" in ('single_message', 'meeting_resolution') or ("governance_workflow"."summon_no" is not null and "governance_workflow"."context_fingerprint" is not null));--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD COLUMN "resolution_draft_id" uuid;--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD CONSTRAINT "governance_workflow_resolution_draft_id_resolution_draft_id_fk" FOREIGN KEY ("resolution_draft_id") REFERENCES "public"."resolution_draft"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "gov_workflow_meeting_resolution_unique" ON "governance_workflow" USING btree ("save_id","resolution_draft_id","intent_type") WHERE "governance_workflow"."source_mode" = 'meeting_resolution' and "governance_workflow"."status" not in ('withdrawn','voided');
