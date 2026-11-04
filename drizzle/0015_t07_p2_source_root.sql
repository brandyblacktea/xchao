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
-- 自引用与来源根引用一律 `no action`（语句末校验），不用 `restrict`（逐行立即拒绝）：
-- 删档时 `save` 同时级联 `workflow_source_root` 与 `governance_workflow`，行删除顺序由 RI 决定，
-- `restrict` 会在父行先删时报错，把合法整档删除误判为违规；`no action` 在语句末检查，
-- 整档删除通过，而「单删父行、留下孤儿子行」仍在语句末 23503 拒绝。
ALTER TABLE "governance_workflow" ADD CONSTRAINT "governance_workflow_source_root_id_workflow_source_root_id_fk" FOREIGN KEY ("source_root_id") REFERENCES "public"."workflow_source_root"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD CONSTRAINT "governance_workflow_parent_workflow_id_governance_workflow_id_fk" FOREIGN KEY ("parent_workflow_id") REFERENCES "public"."governance_workflow"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD CONSTRAINT "governance_workflow_root_workflow_id_governance_workflow_id_fk" FOREIGN KEY ("root_workflow_id") REFERENCES "public"."governance_workflow"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD CONSTRAINT "gov_workflow_route_mode_check" CHECK ("governance_workflow"."route_mode" is null or "governance_workflow"."route_mode" in ('fast','drafter'));--> statement-breakpoint
ALTER TABLE "governance_workflow" ADD CONSTRAINT "gov_workflow_parent_inherit_trust_check" CHECK ("governance_workflow"."parent_inherit_trust" is null or "governance_workflow"."parent_inherit_trust" = 'explicit_revision');--> statement-breakpoint
CREATE UNIQUE INDEX "gov_workflow_source_root_revision_unique" ON "governance_workflow" USING btree ("source_root_id","revision_no") WHERE "governance_workflow"."source_root_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "gov_workflow_parent_unique" ON "governance_workflow" USING btree ("parent_workflow_id") WHERE "governance_workflow"."parent_workflow_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "gov_workflow_p2_active_unique" ON "governance_workflow" USING btree ("source_root_id") WHERE "governance_workflow"."source_root_id" is not null and "governance_workflow"."protocol_version" = 2 and "governance_workflow"."status" not in ('rejected','withdrawn','voided');--> statement-breakpoint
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
-- 旧入口 status 写与 oral 回填/对账共享 advisory 键空间 150015：
--   · 未关联 oral/summon → 单键 150015；已关联 → (150015, hashtext(source_root_id))。
-- 行级 BEFORE 在 PG 中行锁已持有后才跑；回填须 **先** FOR UPDATE oral 行，**再** xact_lock(150015)，
-- 且不得使用 session 150015 在等行锁，与旧入口「行锁 → xact advisory」交错才会 40P01。
-- intent 空白语义与 TS `isMeaningfulIntent`（String.prototype.trim）对齐：
-- POSIX [[:space:]] ≠ JS trim（如 U+00A0/U+FEFF/U+202F）；用 ECMAScript TrimSet 等价 btrim 字符集。
CREATE OR REPLACE FUNCTION public.t07_p2_intent_semantically_present(t text)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT t IS NOT NULL
    AND length(
      btrim(
        t,
        E' \t\n\r\v\f'
          || chr(160)
          || chr(5760)
          || chr(8192)
          || chr(8193)
          || chr(8194)
          || chr(8195)
          || chr(8196)
          || chr(8197)
          || chr(8198)
          || chr(8199)
          || chr(8200)
          || chr(8201)
          || chr(8202)
          || chr(8232)
          || chr(8233)
          || chr(8239)
          || chr(8287)
          || chr(12288)
          || chr(65279)
      )
    ) > 0;
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.t07_p2_legacy_oral_advisory_barrier_trg()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.source_root_id IS NOT NULL THEN
      PERFORM pg_advisory_xact_lock(150015, hashtext(OLD.source_root_id::text));
      RETURN OLD;
    END IF;
    IF (
      (OLD.source_mode = 'single_message' AND OLD.source_message_id IS NOT NULL)
      OR (OLD.source_mode = 'summon' AND OLD.conversation_id IS NOT NULL AND OLD.summon_no IS NOT NULL)
    ) THEN
      PERFORM pg_advisory_xact_lock(150015);
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status IS NOT DISTINCT FROM NEW.status THEN
    RETURN NEW;
  END IF;
  IF NEW.source_root_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(150015, hashtext(NEW.source_root_id::text));
    RETURN NEW;
  END IF;
  IF NOT (
    (NEW.source_mode = 'single_message' AND NEW.source_message_id IS NOT NULL)
    OR (NEW.source_mode = 'summon' AND NEW.conversation_id IS NOT NULL AND NEW.summon_no IS NOT NULL)
  ) THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(150015);
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER governance_workflow_legacy_oral_advisory_barrier
  BEFORE UPDATE OF status ON public.governance_workflow
  FOR EACH ROW EXECUTE FUNCTION public.t07_p2_legacy_oral_advisory_barrier_trg();--> statement-breakpoint
CREATE TRIGGER governance_workflow_legacy_oral_advisory_barrier_del
  BEFORE DELETE ON public.governance_workflow
  FOR EACH ROW EXECUTE FUNCTION public.t07_p2_legacy_oral_advisory_barrier_trg();--> statement-breakpoint
-- ── 组内来源状态规则：**唯一** SQL 定义 ───────────────────────────────────────
-- 与 `src/lib/workflow/p2/legacy-root-conflicts.ts` 的
-- detectLegacyGroupConflict / deriveLegacyRootState / deriveLegacyCurrentWorkflowId 同构。
-- 同一份表驱动夹具 `src/lib/workflow/p2/legacy-root-cases.ts` 同时喂 TS 单测与真 PG 差分，
-- 因此两侧不允许各自「简化」——第六轮复审的三个反例正是 SQL 另造简化状态机造成的。
--
-- 入参：行数组，元素字段
--   id (text) / status (text) / intent_type (text|null) / parent_workflow_id (text|null)
--   created_ms (number|"NaN"|null) / executed_version (number|null) / parent_inherit_trust (text|null)
-- 出参：根 state 与 current workflow id（text；NULL 表示无当前活动稿）。
--
-- 判定顺序与 §2.6.2 / §2.6.3 一致：
--   ① 结构证据（未知 status、非法 executed_version、自指/缺失 parent、缺 intent·严格时间·inherit、
--      环、前驱分叉）→ conflict_frozen
--   ② 单行：voided → executed → approved → open → withdrawn / rejected
--   ③ 多行：冲突优先（F1/F2/F3/F4/F10/F11/F12、整组唯一链闭合、终态边证据），
--      再 voided 永久占位 → executed → approved → open → 链尾终态
CREATE OR REPLACE FUNCTION public.t07_p2_legacy_root_derive(p_rows jsonb)
RETURNS TABLE(root_state text, current_id text)
LANGUAGE plpgsql IMMUTABLE AS $fn$
DECLARE
  n int;
  ids text[];
  sts text[];
  its text[];
  pars text[];
  cms numeric[];
  evs numeric[];
  trs text[];
  i int;
  j int;
  p int;
  kids int;
  cur text;
  anc text[];
  visited text[];
  v_state text;
  v_current text;
  conflict boolean;
  nt int;
  nt_id text;
  n_voided int;
  n_rej int;
  n_wd int;
  n_exec int;
  n_appr int;
  rej_roots int;
  wd_roots int;
  cr_n int;
  cr_roots int;
  cr_root text;
  covers boolean;
  ok boolean;
  tail text;
BEGIN
  v_state := 'conflict_frozen';
  v_current := NULL;
  conflict := false;
  nt := 0; nt_id := NULL;
  n_voided := 0; n_rej := 0; n_wd := 0; n_exec := 0; n_appr := 0;
  rej_roots := 0; wd_roots := 0;
  cr_n := 0; cr_roots := 0; cr_root := NULL;
  ids := ARRAY[]::text[]; sts := ARRAY[]::text[]; its := ARRAY[]::text[];
  pars := ARRAY[]::text[]; cms := ARRAY[]::numeric[]; evs := ARRAY[]::numeric[];
  trs := ARRAY[]::text[];

  n := jsonb_array_length(COALESCE(p_rows, '[]'::jsonb));
  IF n = 0 THEN
    RETURN QUERY SELECT v_state, v_current;
    RETURN;
  END IF;

  FOR i IN 1..n LOOP
    ids := ids || (p_rows -> (i - 1) ->> 'id');
    sts := sts || (p_rows -> (i - 1) ->> 'status');
    its := its || (p_rows -> (i - 1) ->> 'intent_type');
    pars := pars || (p_rows -> (i - 1) ->> 'parent_workflow_id');
    IF (p_rows -> (i - 1) ->> 'created_ms') IS NOT NULL THEN
      cms := cms || (p_rows -> (i - 1) ->> 'created_ms')::numeric;
    ELSE
      cms := cms || NULL::numeric;
    END IF;
    IF (p_rows -> (i - 1) ->> 'executed_version') IS NOT NULL THEN
      evs := evs || (p_rows -> (i - 1) ->> 'executed_version')::numeric;
    ELSE
      evs := evs || NULL::numeric;
    END IF;
    trs := trs || (p_rows -> (i - 1) ->> 'parent_inherit_trust');
  END LOOP;

  -- ① 结构证据 -------------------------------------------------------------
  FOR i IN 1..n LOOP
    IF ids[i] IS NULL THEN
      conflict := true;
    ELSIF sts[i] IS NULL THEN
      conflict := true;
    ELSIF sts[i] = 'approved' THEN
      IF evs[i] IS NOT NULL THEN
        IF evs[i] < 0 OR evs[i] <> trunc(evs[i]) THEN
          conflict := true;
        ELSE
          n_exec := n_exec + 1;
        END IF;
      ELSE
        n_appr := n_appr + 1;
      END IF;
    ELSIF sts[i] = 'voided' THEN
      n_voided := n_voided + 1;
    ELSIF sts[i] = 'rejected' THEN
      n_rej := n_rej + 1;
    ELSIF sts[i] = 'withdrawn' THEN
      n_wd := n_wd + 1;
    ELSIF sts[i] IN ('draft', 'awaiting_drafter', 'awaiting_review',
                     'awaiting_seal', 'awaiting_dispatch', 'awaiting_execution') THEN
      nt := nt + 1;
      nt_id := ids[i];
    ELSE
      conflict := true;
    END IF;
  END LOOP;

  FOR i IN 1..n LOOP
    IF pars[i] IS NULL THEN
      IF sts[i] = 'rejected' THEN rej_roots := rej_roots + 1; END IF;
      IF sts[i] = 'withdrawn' THEN wd_roots := wd_roots + 1; END IF;
      CONTINUE;
    END IF;
    IF pars[i] = ids[i] THEN
      conflict := true;
      CONTINUE;
    END IF;
    p := array_position(ids, pars[i]);
    IF p IS NULL THEN
      conflict := true;
      CONTINUE;
    END IF;
    IF NOT public.t07_p2_intent_semantically_present(its[i])
       OR NOT public.t07_p2_intent_semantically_present(its[p])
       OR its[i] <> its[p] THEN
      conflict := true;
    ELSIF cms[i] IS NULL OR cms[p] IS NULL
          OR cms[i] = 'NaN'::numeric OR cms[p] = 'NaN'::numeric
          OR cms[i] <= cms[p] THEN
      conflict := true;
    ELSIF sts[p] NOT IN ('rejected', 'withdrawn') THEN
      conflict := true;
    ELSIF trs[i] IS DISTINCT FROM 'explicit_revision' THEN
      conflict := true;
    END IF;
  END LOOP;

  FOR i IN 1..n LOOP
    CONTINUE WHEN pars[i] IS NULL;
    kids := 0;
    FOR j IN 1..n LOOP
      IF pars[j] = pars[i] THEN kids := kids + 1; END IF;
    END LOOP;
    IF kids > 1 THEN conflict := true; END IF;
  END LOOP;

  FOR i IN 1..n LOOP
    cur := ids[i];
    visited := ARRAY[]::text[];
    WHILE cur IS NOT NULL LOOP
      IF cur = ANY (visited) THEN
        conflict := true;
        EXIT;
      END IF;
      visited := visited || cur;
      p := array_position(ids, cur);
      EXIT WHEN p IS NULL;
      cur := pars[p];
    END LOOP;
  END LOOP;

  IF conflict THEN
    RETURN QUERY SELECT v_state, v_current;
    RETURN;
  END IF;

  -- ② 单行 -----------------------------------------------------------------
  IF n = 1 THEN
    IF sts[1] = 'voided' THEN
      v_state := 'voided';
    ELSIF sts[1] = 'approved' AND evs[1] IS NOT NULL THEN
      v_state := 'executed';
    ELSIF sts[1] = 'approved' THEN
      v_state := 'approved';
    ELSIF nt = 1 THEN
      v_state := 'open';
      v_current := ids[1];
    ELSIF sts[1] = 'withdrawn' THEN
      v_state := 'withdrawn';
    ELSIF sts[1] = 'rejected' THEN
      v_state := 'rejected';
    END IF;
    RETURN QUERY SELECT v_state, v_current;
    RETURN;
  END IF;

  -- F1：≥2 活动稿 -----------------------------------------------------------
  IF nt >= 2 THEN
    RETURN QUERY SELECT v_state, v_current;
    RETURN;
  END IF;

  -- R31/R32：除 voided 占位外整组须唯一根、无分叉、全覆盖的单链 ------------
  FOR i IN 1..n LOOP
    IF sts[i] <> 'voided' THEN cr_n := cr_n + 1; END IF;
  END LOOP;
  IF cr_n > 1 THEN
    FOR i IN 1..n LOOP
      IF sts[i] <> 'voided' AND pars[i] IS NULL THEN
        cr_roots := cr_roots + 1;
        cr_root := ids[i];
      END IF;
    END LOOP;
    IF cr_roots <> 1 THEN
      RETURN QUERY SELECT v_state, v_current;
      RETURN;
    END IF;
    visited := ARRAY[]::text[];
    cur := cr_root;
    LOOP
      IF cur = ANY (visited) THEN
        RETURN QUERY SELECT v_state, v_current;
        RETURN;
      END IF;
      visited := visited || cur;
      kids := 0;
      tail := NULL;
      FOR i IN 1..n LOOP
        IF sts[i] <> 'voided' AND pars[i] = cur THEN
          kids := kids + 1;
          tail := ids[i];
        END IF;
      END LOOP;
      EXIT WHEN kids = 0;
      IF kids > 1 THEN
        RETURN QUERY SELECT v_state, v_current;
        RETURN;
      END IF;
      cur := tail;
    END LOOP;
    IF COALESCE(array_length(visited, 1), 0) <> cr_n THEN
      RETURN QUERY SELECT v_state, v_current;
      RETURN;
    END IF;
  END IF;

  -- F10：voided 永久占位 + 任何活动稿 --------------------------------------
  IF n_voided > 0 AND nt >= 1 THEN
    RETURN QUERY SELECT v_state, v_current;
    RETURN;
  END IF;

  -- F11：已执行 + 活动稿 ----------------------------------------------------
  IF n_exec > 0 AND nt >= 1 THEN
    RETURN QUERY SELECT v_state, v_current;
    RETURN;
  END IF;

  -- F2/R34：未执行 approved 与终态并存时，须整条唯一可信链覆盖全部终态 ------
  IF n_appr > 0 AND (n_rej > 0 OR n_wd > 0) THEN
    covers := false;
    FOR i IN 1..n LOOP
      CONTINUE WHEN NOT (sts[i] = 'approved' AND evs[i] IS NULL);
      anc := ARRAY[]::text[];
      ok := true;
      cur := ids[i];
      LOOP
        IF cur = ANY (anc) THEN
          ok := false;
          EXIT;
        END IF;
        anc := anc || cur;
        p := array_position(ids, cur);
        IF p IS NULL THEN
          ok := false;
          EXIT;
        END IF;
        EXIT WHEN pars[p] IS NULL;
        cur := pars[p];
      END LOOP;
      IF ok THEN
        p := array_position(ids, anc[array_length(anc, 1)]);
        IF p IS NULL OR sts[p] NOT IN ('rejected', 'withdrawn') THEN
          ok := false;
        ELSE
          FOR j IN 1..n LOOP
            IF sts[j] IN ('rejected', 'withdrawn') AND NOT (ids[j] = ANY (anc)) THEN
              ok := false;
            END IF;
          END LOOP;
        END IF;
      END IF;
      IF ok THEN
        covers := true;
        EXIT;
      END IF;
    END LOOP;
    IF NOT covers THEN
      RETURN QUERY SELECT v_state, v_current;
      RETURN;
    END IF;
  END IF;

  -- F3/F12：≥2 独立 rejected / ≥2 独立 withdrawn ---------------------------
  IF rej_roots >= 2 OR wd_roots >= 2 THEN
    RETURN QUERY SELECT v_state, v_current;
    RETURN;
  END IF;

  -- F4：已执行 + 未执行 approved（无 voided） ------------------------------
  IF n_exec > 0 AND n_appr > 0 AND n_voided = 0 THEN
    RETURN QUERY SELECT v_state, v_current;
    RETURN;
  END IF;

  -- F5–F8：approved + 活动稿 ----------------------------------------------
  IF n_appr > 0 AND nt >= 1 THEN
    RETURN QUERY SELECT v_state, v_current;
    RETURN;
  END IF;

  -- 终态 + 活动稿：活动稿须沿可信 parent 链抵达 rejected/withdrawn 根 ------
  IF nt >= 1 AND (n_rej > 0 OR n_wd > 0) THEN
    FOR i IN 1..n LOOP
      CONTINUE WHEN sts[i] = 'voided';
      CONTINUE WHEN sts[i] NOT IN ('draft', 'awaiting_drafter', 'awaiting_review',
                                   'awaiting_seal', 'awaiting_dispatch', 'awaiting_execution');
      cur := ids[i];
      LOOP
        p := array_position(ids, cur);
        IF p IS NULL THEN
          RETURN QUERY SELECT v_state, v_current;
          RETURN;
        END IF;
        EXIT WHEN pars[p] IS NULL;
        cur := pars[p];
      END LOOP;
      p := array_position(ids, cur);
      IF p IS NULL OR sts[p] NOT IN ('rejected', 'withdrawn') THEN
        RETURN QUERY SELECT v_state, v_current;
        RETURN;
      END IF;
    END LOOP;
  END IF;

  -- ③ 根 state 优先级 ------------------------------------------------------
  IF n_voided > 0 THEN
    v_state := 'voided';
    RETURN QUERY SELECT v_state, v_current;
    RETURN;
  END IF;
  IF n_exec > 0 THEN
    v_state := 'executed';
    RETURN QUERY SELECT v_state, v_current;
    RETURN;
  END IF;
  IF n_appr > 0 THEN
    v_state := 'approved';
    RETURN QUERY SELECT v_state, v_current;
    RETURN;
  END IF;
  IF nt = 1 THEN
    v_state := 'open';
    v_current := nt_id;
    RETURN QUERY SELECT v_state, v_current;
    RETURN;
  END IF;

  tail := NULL;
  FOR i IN 1..n LOOP
    CONTINUE WHEN sts[i] = 'voided';
    kids := 0;
    FOR j IN 1..n LOOP
      IF sts[j] <> 'voided' AND pars[j] = ids[i] THEN kids := kids + 1; END IF;
    END LOOP;
    IF kids = 0 THEN tail := sts[i]; END IF;
  END LOOP;

  IF tail = 'withdrawn' THEN
    v_state := 'withdrawn';
  ELSIF tail = 'rejected' THEN
    v_state := 'rejected';
  ELSIF n_rej > 0 THEN
    v_state := 'rejected';
  ELSIF n_wd > 0 THEN
    v_state := 'withdrawn';
  END IF;

  RETURN QUERY SELECT v_state, v_current;
  RETURN;
END;
$fn$;--> statement-breakpoint
-- 按组内 oral workflow 重算根 state/current/latest（回填交错撤回、旧入口 status 变更后）。
-- 锁序：per-root advisory (150015, hashtext(root)) → 读组 → 派生 → 条件 UPDATE。
-- 派生**只**来自 t07_p2_legacy_root_derive，本函数不再另存一份简化状态机。
CREATE OR REPLACE FUNCTION public.t07_p2_refresh_workflow_source_root(p_root_id uuid)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  grp jsonb;
  rows_n int;
  latest_wf uuid;
  cur_state text;
  new_state text;
  new_current_text text;
  new_current uuid;
  rev_cnt int;
BEGIN
  IF p_root_id IS NULL THEN
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock(150015, hashtext(p_root_id::text));

  SELECT r.state INTO cur_state FROM public.workflow_source_root r WHERE r.id = p_root_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT jsonb_agg(jsonb_build_object(
           'id', w.id::text,
           'status', w.status,
           'intent_type', w.intent_type,
           'parent_workflow_id', w.parent_workflow_id::text,
           'created_ms', (extract(epoch FROM w.created_at) * 1000)::numeric,
           'executed_version', w.executed_version,
           'parent_inherit_trust', w.parent_inherit_trust
         ) ORDER BY w.id),
         count(*)::int
    INTO grp, rows_n
  FROM public.governance_workflow w
  WHERE w.source_root_id = p_root_id;

  IF rows_n = 0 THEN
    IF cur_state = 'conflict_frozen' THEN
      RETURN;
    END IF;
    UPDATE public.workflow_source_root r
    SET current_workflow_id = NULL,
        latest_workflow_id = NULL,
        state = CASE WHEN r.state = 'open' THEN 'conflict_frozen' ELSE r.state END,
        updated_at = now()
    WHERE r.id = p_root_id;
    RETURN;
  END IF;

  SELECT w.id INTO latest_wf
  FROM public.governance_workflow w
  WHERE w.source_root_id = p_root_id
  ORDER BY w.created_at DESC, w.id DESC
  LIMIT 1;

  IF cur_state = 'conflict_frozen' THEN
    RETURN;
  END IF;

  SELECT d.root_state, d.current_id
    INTO new_state, new_current_text
  FROM public.t07_p2_legacy_root_derive(grp) d;

  new_current := CASE WHEN new_current_text IS NULL THEN NULL ELSE new_current_text::uuid END;

  SELECT GREATEST(
    COALESCE(r.revision_count, 0),
    COALESCE((
      SELECT max(w.revision_no)::int FROM public.governance_workflow w WHERE w.source_root_id = p_root_id
    ), 0),
    rows_n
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
-- 影响组的列变化都重算根：status、挂根/解链、executed_version（execute/undo 只写它，不改 status），
-- 以及 intent/parent/inherit 证据列（旧实例可能补写 parent 链）。
CREATE OR REPLACE FUNCTION public.governance_workflow_oral_root_sync_trg()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.source_root_id IS NOT NULL
     AND (NEW.source_root_id IS NULL OR NEW.source_root_id IS DISTINCT FROM OLD.source_root_id) THEN
    PERFORM public.t07_p2_refresh_workflow_source_root(OLD.source_root_id);
  END IF;
  IF NEW.source_root_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
    AND OLD.status IS NOT DISTINCT FROM NEW.status
    AND OLD.source_root_id IS NOT DISTINCT FROM NEW.source_root_id
    AND OLD.executed_version IS NOT DISTINCT FROM NEW.executed_version
    AND OLD.intent_type IS NOT DISTINCT FROM NEW.intent_type
    AND OLD.parent_workflow_id IS NOT DISTINCT FROM NEW.parent_workflow_id
    AND OLD.parent_inherit_trust IS NOT DISTINCT FROM NEW.parent_inherit_trust
    AND OLD.created_at IS NOT DISTINCT FROM NEW.created_at THEN
    RETURN NEW;
  END IF;
  PERFORM public.t07_p2_refresh_workflow_source_root(NEW.source_root_id);
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER governance_workflow_oral_root_sync
  AFTER INSERT OR UPDATE OF status, source_root_id, executed_version,
    intent_type, parent_workflow_id, parent_inherit_trust, created_at
  ON public.governance_workflow
  FOR EACH ROW EXECUTE FUNCTION public.governance_workflow_oral_root_sync_trg();--> statement-breakpoint
-- 删除组内行后同样重算（删除本身受 `no action` FK 约束：仅删档级联这一种合法路径）。
CREATE OR REPLACE FUNCTION public.governance_workflow_oral_root_delete_trg()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.source_root_id IS NOT NULL THEN
    PERFORM public.t07_p2_refresh_workflow_source_root(OLD.source_root_id);
  END IF;
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER governance_workflow_oral_root_delete
  AFTER DELETE ON public.governance_workflow
  FOR EACH ROW EXECUTE FUNCTION public.governance_workflow_oral_root_delete_trg();
