DROP INDEX IF EXISTS "gov_workflow_meeting_resolution_unique";--> statement-breakpoint
ALTER TABLE "governance_workflow" DROP CONSTRAINT IF EXISTS "governance_workflow_resolution_draft_id_resolution_draft_id_fk";--> statement-breakpoint
ALTER TABLE "governance_workflow" DROP COLUMN IF EXISTS "resolution_draft_id";--> statement-breakpoint
ALTER TABLE "governance_workflow" DROP CONSTRAINT IF EXISTS "gov_workflow_summon_context_check";--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD CONSTRAINT "gov_workflow_summon_context_check" CHECK ("governance_workflow"."source_mode" = 'single_message' or ("governance_workflow"."summon_no" is not null and "governance_workflow"."context_fingerprint" is not null));--> statement-breakpoint
ALTER TABLE "governance_workflow" DROP CONSTRAINT IF EXISTS "gov_workflow_source_mode_check";--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD CONSTRAINT "gov_workflow_source_mode_check" CHECK ("governance_workflow"."source_mode" in ('single_message', 'summon'));
