-- T07-P2 会议成旨简化：删除 0015 引入的 7 个触发器与 9 个存储函数。
-- 依据：委员会裁决_T07-P2会议成旨简化_2026-11-05.md 第一节、第四节。
-- 约束：必须保留 workflow_source_root 表、source_root_id 列及全部既有数据，只作只读留档。
-- 不得做任何 DELETE，不得改动任何列类型或默认值。

DROP TRIGGER IF EXISTS governance_workflow_oral_root_delete ON public.governance_workflow;--> statement-breakpoint
DROP TRIGGER IF EXISTS governance_workflow_oral_root_sync ON public.governance_workflow;--> statement-breakpoint
DROP TRIGGER IF EXISTS governance_workflow_source_root_link_guard ON public.governance_workflow;--> statement-breakpoint
DROP TRIGGER IF EXISTS governance_workflow_legacy_oral_advisory_barrier_del ON public.governance_workflow;--> statement-breakpoint
DROP TRIGGER IF EXISTS governance_workflow_legacy_oral_advisory_barrier ON public.governance_workflow;--> statement-breakpoint
DROP TRIGGER IF EXISTS governance_workflow_source_root_scope ON public.governance_workflow;--> statement-breakpoint
DROP TRIGGER IF EXISTS workflow_source_root_wf_ref ON public.workflow_source_root;--> statement-breakpoint
DROP FUNCTION IF EXISTS public.governance_workflow_oral_root_delete_trg();--> statement-breakpoint
DROP FUNCTION IF EXISTS public.governance_workflow_oral_root_sync_trg();--> statement-breakpoint
DROP FUNCTION IF EXISTS public.governance_workflow_source_root_link_guard_trg();--> statement-breakpoint
DROP FUNCTION IF EXISTS public.t07_p2_refresh_workflow_source_root(uuid);--> statement-breakpoint
DROP FUNCTION IF EXISTS public.t07_p2_legacy_root_derive(jsonb);--> statement-breakpoint
DROP FUNCTION IF EXISTS public.t07_p2_intent_semantically_present(text);--> statement-breakpoint
DROP FUNCTION IF EXISTS public.t07_p2_legacy_oral_advisory_barrier_trg();--> statement-breakpoint
DROP FUNCTION IF EXISTS public.governance_workflow_source_root_scope_trg();--> statement-breakpoint
DROP FUNCTION IF EXISTS public.workflow_source_root_wf_ref_trg();
