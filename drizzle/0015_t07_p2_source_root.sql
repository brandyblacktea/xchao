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
CREATE UNIQUE INDEX "gov_workflow_p2_active_unique" ON "governance_workflow" USING btree ("source_root_id") WHERE "governance_workflow"."source_root_id" is not null and "governance_workflow"."protocol_version" = 2 and "governance_workflow"."status" not in ('rejected','withdrawn','voided');
--> statement-breakpoint
-- R1 分阶段：保留 legacy oral/summon 唯一索引，直至全部入口切到 P2 来源根协议（见 0016 或运维 runbook）。
-- DROP INDEX 移至后续迁移；升级窗口内旧实例仍依赖 DB 级去重。
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.governance_workflow_source_root_scope_trg()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.source_root_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.workflow_source_root r
      WHERE r.id = NEW.source_root_id
        AND r.user_id = NEW.user_id
        AND r.save_id = NEW.save_id
    ) THEN
      RAISE EXCEPTION 'source_root_id 与 workflow user_id/save_id 不一致'
        USING ERRCODE = '23503';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER governance_workflow_source_root_scope
  BEFORE INSERT OR UPDATE OF source_root_id ON public.governance_workflow
  FOR EACH ROW EXECUTE FUNCTION public.governance_workflow_source_root_scope_trg();--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.workflow_source_root_wf_ref_trg()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cur record;
DECLARE lat record;
BEGIN
  IF NEW.current_workflow_id IS NOT NULL THEN
    SELECT user_id, save_id, source_root_id INTO cur
    FROM public.governance_workflow WHERE id = NEW.current_workflow_id;
    IF NOT FOUND OR cur.user_id IS DISTINCT FROM NEW.user_id OR cur.save_id IS DISTINCT FROM NEW.save_id THEN
      RAISE EXCEPTION 'current_workflow_id 不在来源根 user/save 范围'
        USING ERRCODE = '23503';
    END IF;
    IF cur.source_root_id IS NOT NULL AND cur.source_root_id IS DISTINCT FROM NEW.id THEN
      RAISE EXCEPTION 'current_workflow_id 不属于本来源根'
        USING ERRCODE = '23503';
    END IF;
  END IF;
  IF NEW.latest_workflow_id IS NOT NULL THEN
    SELECT user_id, save_id, source_root_id INTO lat
    FROM public.governance_workflow WHERE id = NEW.latest_workflow_id;
    IF NOT FOUND OR lat.user_id IS DISTINCT FROM NEW.user_id OR lat.save_id IS DISTINCT FROM NEW.save_id THEN
      RAISE EXCEPTION 'latest_workflow_id 不在来源根 user/save 范围'
        USING ERRCODE = '23503';
    END IF;
    IF lat.source_root_id IS NOT NULL AND lat.source_root_id IS DISTINCT FROM NEW.id THEN
      RAISE EXCEPTION 'latest_workflow_id 不属于本来源根'
        USING ERRCODE = '23503';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER workflow_source_root_wf_ref
  BEFORE INSERT OR UPDATE OF current_workflow_id, latest_workflow_id ON public.workflow_source_root
  FOR EACH ROW EXECUTE FUNCTION public.workflow_source_root_wf_ref_trg();--> statement-breakpoint
-- 第五轮：旧入口 status 写与 oral 回填共享 advisory 150015（xact 锁与 session 锁互斥，不阻塞非 oral 写）。
CREATE OR REPLACE FUNCTION public.t07_p2_legacy_oral_advisory_barrier_trg()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.source_root_id IS NOT NULL THEN
    RETURN NEW;
  END IF;
  IF NOT (
    (NEW.source_mode = 'single_message' AND NEW.source_message_id IS NOT NULL)
    OR (NEW.source_mode = 'summon' AND NEW.conversation_id IS NOT NULL AND NEW.summon_no IS NOT NULL)
  ) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status IS NOT DISTINCT FROM NEW.status THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(150015);
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER governance_workflow_legacy_oral_advisory_barrier
  BEFORE UPDATE OF status ON public.governance_workflow
  FOR EACH ROW EXECUTE FUNCTION public.t07_p2_legacy_oral_advisory_barrier_trg();--> statement-breakpoint
-- 按组内 oral workflow 重算根 state/current/latest（回填交错撤回、旧入口 status 变更后）。
CREATE OR REPLACE FUNCTION public.t07_p2_refresh_workflow_source_root(p_root_id uuid)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  open_count int;
  open_wf uuid;
  latest_wf uuid;
  latest_st text;
  new_state text;
  new_current uuid;
  rev_cnt int;
BEGIN
  IF p_root_id IS NULL THEN
    RETURN;
  END IF;

  SELECT w.id, w.status INTO latest_wf, latest_st
  FROM public.governance_workflow w
  WHERE w.source_root_id = p_root_id
  ORDER BY w.created_at DESC, w.id DESC
  LIMIT 1;

  IF latest_wf IS NULL THEN
    RETURN;
  END IF;

  SELECT count(*)::int INTO open_count
  FROM public.governance_workflow w
  WHERE w.source_root_id = p_root_id
    AND w.status IN ('draft', 'awaiting_review');

  IF open_count = 1 THEN
    SELECT w.id INTO open_wf
    FROM public.governance_workflow w
    WHERE w.source_root_id = p_root_id
      AND w.status IN ('draft', 'awaiting_review')
    LIMIT 1;
    new_state := 'open';
    new_current := open_wf;
  ELSIF open_count > 1 THEN
    new_state := 'conflict_frozen';
    new_current := NULL;
  ELSE
    new_current := NULL;
    IF EXISTS (
      SELECT 1 FROM public.governance_workflow w
      WHERE w.source_root_id = p_root_id AND w.status = 'voided'
    ) THEN
      new_state := 'voided';
    ELSIF EXISTS (
      SELECT 1 FROM public.governance_workflow w
      WHERE w.source_root_id = p_root_id AND w.status = 'executed'
    ) THEN
      new_state := 'executed';
    ELSIF EXISTS (
      SELECT 1 FROM public.governance_workflow w
      WHERE w.source_root_id = p_root_id
        AND w.status = 'approved'
        AND (w.executed_version IS NULL OR w.executed_version = 0)
    ) THEN
      new_state := 'approved';
    ELSIF latest_st = 'withdrawn' THEN
      new_state := 'withdrawn';
    ELSIF latest_st = 'rejected' THEN
      new_state := 'rejected';
    ELSIF EXISTS (
      SELECT 1 FROM public.governance_workflow w
      WHERE w.source_root_id = p_root_id AND w.status = 'withdrawn'
    ) THEN
      new_state := 'withdrawn';
    ELSIF EXISTS (
      SELECT 1 FROM public.governance_workflow w
      WHERE w.source_root_id = p_root_id AND w.status = 'rejected'
    ) THEN
      new_state := 'rejected';
    ELSE
      new_state := 'conflict_frozen';
    END IF;
  END IF;

  SELECT GREATEST(
    COALESCE(r.revision_count, 0),
    COALESCE((
      SELECT max(w.revision_no)::int FROM public.governance_workflow w WHERE w.source_root_id = p_root_id
    ), 0),
    (SELECT count(*)::int FROM public.governance_workflow w WHERE w.source_root_id = p_root_id)
  ) INTO rev_cnt
  FROM public.workflow_source_root r
  WHERE r.id = p_root_id;

  UPDATE public.workflow_source_root r
  SET state = new_state,
      current_workflow_id = new_current,
      latest_workflow_id = latest_wf,
      revision_count = rev_cnt,
      updated_at = now()
  WHERE r.id = p_root_id;
END;
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.governance_workflow_source_root_link_guard_trg()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.source_root_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.source_root_id IS NOT DISTINCT FROM NEW.source_root_id THEN
    RETURN NEW;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.workflow_source_root r
    WHERE (r.current_workflow_id = NEW.id OR r.latest_workflow_id = NEW.id)
      AND r.id IS DISTINCT FROM NEW.source_root_id
  ) THEN
    RAISE EXCEPTION 'workflow 已被异根 current/latest 引用，禁止挂到本来源根'
      USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER governance_workflow_source_root_link_guard
  BEFORE INSERT OR UPDATE OF source_root_id ON public.governance_workflow
  FOR EACH ROW EXECUTE FUNCTION public.governance_workflow_source_root_link_guard_trg();--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.governance_workflow_oral_root_sync_trg()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.source_root_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
    AND OLD.status IS NOT DISTINCT FROM NEW.status
    AND OLD.source_root_id IS NOT DISTINCT FROM NEW.source_root_id THEN
    RETURN NEW;
  END IF;
  PERFORM public.t07_p2_refresh_workflow_source_root(NEW.source_root_id);
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER governance_workflow_oral_root_sync
  AFTER INSERT OR UPDATE OF status, source_root_id ON public.governance_workflow
  FOR EACH ROW EXECUTE FUNCTION public.governance_workflow_oral_root_sync_trg();
