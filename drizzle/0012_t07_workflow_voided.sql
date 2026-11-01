ALTER TABLE "governance_workflow" DROP CONSTRAINT "gov_workflow_status_check";--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD CONSTRAINT "gov_workflow_status_check" CHECK ("governance_workflow"."status" in ('draft', 'awaiting_review', 'approved', 'rejected', 'withdrawn', 'voided'));
