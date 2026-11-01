ALTER TABLE "governance_workflow" ADD COLUMN "conversation_id" uuid;--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD COLUMN "summon_no" integer;--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD COLUMN "context_fingerprint" text;--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD COLUMN "source_mode" text DEFAULT 'single_message' NOT NULL;--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD CONSTRAINT "governance_workflow_conversation_id_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversation"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "gov_workflow_summon_unique" ON "governance_workflow" USING btree ("save_id","conversation_id","summon_no","intent_type") WHERE "governance_workflow"."source_mode" = 'summon' and "governance_workflow"."status" <> 'withdrawn';--> statement-breakpoint
CREATE INDEX "gov_workflow_conversation_idx" ON "governance_workflow" USING btree ("conversation_id","summon_no");--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD CONSTRAINT "gov_workflow_source_mode_check" CHECK ("governance_workflow"."source_mode" in ('single_message', 'summon'));--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD CONSTRAINT "gov_workflow_summon_context_check" CHECK ("governance_workflow"."source_mode" = 'single_message' or ("governance_workflow"."summon_no" is not null and "governance_workflow"."context_fingerprint" is not null));