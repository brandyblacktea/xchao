-- T07-P2 0015 回滚（阶段 A+B oral；不含 meeting_matter_line 阶段 C）
-- **须先** `npx tsx scripts/precheck-t07-p2-0015-rollback.ts`；有 oral/summon 重复草稿或 source_root 关联时 CREATE UNIQUE 会失败。
-- 有 protocol_version=2 或已回填 source_root 时须人工 remediation，禁止隐式删行。

CREATE UNIQUE INDEX IF NOT EXISTS "gov_workflow_oral_decree_unique" ON "governance_workflow" USING btree ("save_id","source_message_id","intent_type") WHERE "governance_workflow"."source_message_id" is not null and "governance_workflow"."status" <> 'withdrawn';
CREATE UNIQUE INDEX IF NOT EXISTS "gov_workflow_summon_unique" ON "governance_workflow" USING btree ("save_id","conversation_id","summon_no","intent_type") WHERE "governance_workflow"."source_mode" = 'summon' and "governance_workflow"."status" <> 'withdrawn';

DROP INDEX IF EXISTS "gov_workflow_p2_active_unique";
DROP INDEX IF EXISTS "gov_workflow_parent_unique";
DROP INDEX IF EXISTS "gov_workflow_source_root_revision_unique";

DROP TRIGGER IF EXISTS governance_workflow_oral_root_delete ON public.governance_workflow;
DROP TRIGGER IF EXISTS governance_workflow_oral_root_sync ON public.governance_workflow;
DROP TRIGGER IF EXISTS governance_workflow_source_root_link_guard ON public.governance_workflow;
DROP TRIGGER IF EXISTS governance_workflow_legacy_oral_advisory_barrier_del ON public.governance_workflow;
DROP TRIGGER IF EXISTS governance_workflow_legacy_oral_advisory_barrier ON public.governance_workflow;
DROP TRIGGER IF EXISTS governance_workflow_source_root_scope ON public.governance_workflow;
DROP TRIGGER IF EXISTS workflow_source_root_wf_ref ON public.workflow_source_root;
DROP FUNCTION IF EXISTS public.governance_workflow_oral_root_delete_trg();
DROP FUNCTION IF EXISTS public.governance_workflow_oral_root_sync_trg();
DROP FUNCTION IF EXISTS public.governance_workflow_source_root_link_guard_trg();
DROP FUNCTION IF EXISTS public.t07_p2_refresh_workflow_source_root(uuid);
DROP FUNCTION IF EXISTS public.t07_p2_legacy_root_derive(jsonb);
DROP FUNCTION IF EXISTS public.t07_p2_intent_semantically_present(text);
DROP FUNCTION IF EXISTS public.t07_p2_legacy_oral_advisory_barrier_trg();
DROP FUNCTION IF EXISTS public.governance_workflow_source_root_scope_trg();
DROP FUNCTION IF EXISTS public.workflow_source_root_wf_ref_trg();

ALTER TABLE "governance_workflow" DROP CONSTRAINT IF EXISTS "gov_workflow_parent_inherit_trust_check";
ALTER TABLE "governance_workflow" DROP CONSTRAINT IF EXISTS "gov_workflow_route_mode_check";
ALTER TABLE "governance_workflow" DROP CONSTRAINT IF EXISTS "governance_workflow_root_workflow_id_governance_workflow_id_fk";
ALTER TABLE "governance_workflow" DROP CONSTRAINT IF EXISTS "governance_workflow_parent_workflow_id_governance_workflow_id_fk";
ALTER TABLE "governance_workflow" DROP CONSTRAINT IF EXISTS "governance_workflow_source_root_id_workflow_source_root_id_fk";

ALTER TABLE "governance_workflow" DROP COLUMN IF EXISTS "parent_inherit_trust";
ALTER TABLE "governance_workflow" DROP COLUMN IF EXISTS "route_mode";
ALTER TABLE "governance_workflow" DROP COLUMN IF EXISTS "protocol_version";
ALTER TABLE "governance_workflow" DROP COLUMN IF EXISTS "root_workflow_id";
ALTER TABLE "governance_workflow" DROP COLUMN IF EXISTS "parent_workflow_id";
ALTER TABLE "governance_workflow" DROP COLUMN IF EXISTS "revision_no";
ALTER TABLE "governance_workflow" DROP COLUMN IF EXISTS "source_root_id";

DROP TABLE IF EXISTS "workflow_source_root";
