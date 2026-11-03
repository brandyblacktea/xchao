-- T07-P2 0015 回滚（阶段 A+B oral；不含 meeting_matter_line 阶段 C）
-- 执行前须确认无 protocol_version=2 行依赖新约束。

CREATE UNIQUE INDEX IF NOT EXISTS "gov_workflow_oral_decree_unique" ON "governance_workflow" USING btree ("save_id","source_message_id","intent_type") WHERE "governance_workflow"."source_message_id" is not null and "governance_workflow"."status" <> 'withdrawn';
CREATE UNIQUE INDEX IF NOT EXISTS "gov_workflow_summon_unique" ON "governance_workflow" USING btree ("save_id","conversation_id","summon_no","intent_type") WHERE "governance_workflow"."source_mode" = 'summon' and "governance_workflow"."status" <> 'withdrawn';

DROP INDEX IF EXISTS "gov_workflow_p2_active_unique";
DROP INDEX IF EXISTS "gov_workflow_parent_unique";
DROP INDEX IF EXISTS "gov_workflow_source_root_revision_unique";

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
