"use client";

import { useCallback, useMemo, useState } from "react";

import { interpretApplyReceipt, type ApplyReceipt } from "@/lib/org/changes/receipt-view";

/**
 * 组织管理面板（P1b-2 工单 §9）。
 *
 * 三段，对应工单 §9 的三条：
 * 1. **未启用**：显示「核对并启用」，列明技术映射与正式变更的区别，**不强制迁移**；
 * 2. **已启用**：提出变更（免职/任职/主职/职权）、指定交接、查看权限来源；
 * 3. **状态区分**：草稿 / 待补条件 / 可执行 / 判定成功 / 封驳，五种各用一句话说明下一步。
 *
 * 纪律：
 * - 客户端只提交**结构化方案**，骰点与「已批准」由服务端重做；
 * - 每次写请求带 `Idempotency-Key`（重试不重复动作）与两个版本号（过期即拒）；
 * - 执行前**不显示「已成功」**，只显示「核对通过」。
 */

export interface ExtCharacter {
  id: string;
  engineName: string;
  status: string;
}
export interface ExtPosition {
  id: string;
  unitId: string;
  name: string;
  head?: boolean;
}
export interface ExtUnit {
  id: string;
  name: string;
  status: string;
}
export interface ExtAppointment {
  id: string;
  characterId: string;
  positionId: string;
  status: string;
  primary: boolean;
  startTurn: number;
  endTurn?: number | null;
}

export interface OrgPanelProps {
  saveId: string;
  enabled: boolean;
  saveVersion: number;
  orgRevision: number | null;
  units: ExtUnit[];
  positions: ExtPosition[];
  characters: ExtCharacter[];
  appointments: ExtAppointment[];
  /** 有未完成草稿时的摘要 */
  draft: { ops: unknown[]; note?: string | null; blocked?: boolean } | null;
  draftStale: boolean;
}

type Op =
  | { op: "enable-org-ext" }
  | { op: "unassign"; appointmentId: string; handoverTo?: string }
  | { op: "assign"; characterId: string; positionId: string }
  | { op: "change-primary"; characterId: string; appointmentId: string }
  | { op: "set-authority"; field: string; value: string | string[] | number };

/** 方案状态：只在前端区分，最终以服务端核对结果为准。 */
type Phase = "idle" | "previewing" | "ready" | "blocked" | "applying" | "applied" | "rejected" | "voided" | "error";

interface PreviewData {
  enabled: boolean;
  executory: boolean;
  blockers: string[];
  expectedSaveVersion: number;
  currentOrgRevision: number | null;
  classification: { counts: Record<string, number>; dice: boolean; advance: boolean };
  techMapping?: { units: number; positions: number; characters: number; appointments: number; notes: string[] };
  handover?: {
    leaving: { engineName: string; reason: string }[];
    affected?: { engineName: string; reason: string }[];
    tasks: { id: string; title: string; who: string; requiresReview?: boolean }[];
    handoverTo: string | null;
    taskPlan: { id: string; title: string; to: string; requiresReview?: boolean }[];
    blockers: string[];
  };
}

const STATE_STYLE: Record<Phase, string> = {
  idle: "text-[var(--color-ink-soft)]",
  previewing: "text-[var(--color-ink-soft)]",
  ready: "text-[var(--color-gold)]",
  blocked: "text-[var(--color-cinnabar)]",
  applying: "text-[var(--color-ink-soft)]",
  applied: "text-[var(--color-gold)]",
  rejected: "text-[var(--color-cinnabar)]",
  voided: "text-[var(--color-cinnabar)]",
  error: "text-[var(--color-cinnabar)]",
};

const PHASE_LABEL: Record<Phase, string> = {
  idle: "尚未核对",
  previewing: "核对中…",
  ready: "核对通过（尚未执行）",
  blocked: "待补条件",
  applying: "执行中…",
  applied: "已生效",
  rejected: "判定封驳（后果已入账）",
  voided: "回执已失效（历史记录）",
  error: "请求失败",
};

export function OrgPanel(props: OrgPanelProps) {
  const { saveId, enabled, units, positions, characters, appointments } = props;

  const [ops, setOps] = useState<Op[]>([]);
  const [phase, setPhase] = useState<Phase>("idle");
  const [message, setMessage] = useState<string>("");
  const [preview, setPreview] = useState<PreviewData | null>(null);
  const [result, setResult] = useState<{
    kind?: string;
    applied?: boolean;
    verdict?: { 结果: string } | null;
    notes?: string[];
    replayed?: boolean;
    voided?: boolean;
    voidedReason?: string;
    handover?: { leaving: { engineName: string }[]; handoverTo: string | null; movedTasks: string[]; vacatedTasks?: string[]; tasks?: { id: string; title: string }[] };
  } | null>(null);

  /** 每次写操作一个新键：重试同一次点击不该重新执行（工单 §8）。 */
  const [idemKey, setIdemKey] = useState(() => newKey());
  const [saveVersion, setSaveVersion] = useState(props.saveVersion);
  const [orgRevision, setOrgRevision] = useState(props.orgRevision);

  const charName = useMemo(() => new Map(characters.map((c) => [c.id, c.engineName])), [characters]);
  const posName = useMemo(() => new Map(positions.map((p) => [p.id, p.name])), [positions]);
  const unitName = useMemo(() => new Map(units.map((u) => [u.id, u.name])), [units]);

  const live = useMemo(() => appointments.filter((a) => a.status === "active"), [appointments]);

  const preview0 = useCallback(
    async (next: Op[]): Promise<PreviewData | null> => {
      setPhase("previewing");
      setMessage("");
      try {
        const res = await fetch(`/api/saves/${saveId}/organization/preview`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ops: next }),
        });
        const body = (await res.json()) as { ok: boolean; data?: PreviewData; error?: string };
        if (!body.ok || !body.data) {
          setPhase("error");
          setMessage(body.error ?? "核对失败");
          return null;
        }
        setPreview(body.data);
        setPhase(body.data.executory ? "ready" : "blocked");
        setMessage("");
        return body.data;
      } catch (err) {
        setPhase("error");
        setMessage(err instanceof Error ? err.message : String(err));
        return null;
      }
    },
    [saveId],
  );

  const apply = useCallback(async () => {
    if (ops.length === 0) return;
    setPhase("applying");
    setMessage("");
    try {
      const res = await fetch(`/api/saves/${saveId}/organization/apply`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": idemKey },
        body: JSON.stringify({
          ops,
          expectedSaveVersion: saveVersion,
          expectedOrgRevision: orgRevision,
        }),
      });
      const body = (await res.json()) as ApplyReceipt;
      // 回执的解释只在一处（`receipt-view.ts`）：服务端早已返回 `voided`，
      // 原实现不读它，于是撤销之后照样显示「已生效」并把方案清空（复验 B2）。
      const view = interpretApplyReceipt(body, res.status);
      setResult((body.data ?? null) as never);
      setMessage(view.reason);
      setPhase(view.phase);

      if (typeof view.saveVersion === "number") setSaveVersion(view.saveVersion);
      if (typeof view.orgRevision === "number") setOrgRevision(view.orgRevision);

      if (view.keepPlan) {
        // 失效/失败：方案留着、核对结果作废——必须先按最新版本重新核对，
        // **不自动换键重投已撤销的动作**（那等于绕过「撤销」这个明确动作）。
        setPreview(null);
        setIdemKey(newKey());
        return;
      }
      setOps([]);
      setPreview(null);
      // 下一次操作换新键：同一键只对应一次动作
      setIdemKey(newKey());
    } catch (err) {
      setPhase("error");
      setMessage(err instanceof Error ? err.message : String(err));
    }
  }, [ops, saveId, saveVersion, orgRevision, idemKey]);

  const saveDraft = useCallback(async () => {
    if (ops.length === 0) return;
    try {
      const res = await fetch(`/api/saves/${saveId}/organization/drafts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ops, note: "角色页保存" }),
      });
      const body = (await res.json()) as { ok: boolean; data?: { blocked?: boolean }; error?: string };
      setMessage(body.ok ? `已存为草稿${body.data?.blocked ? "（含待补条件）" : ""}；草稿不生效` : body.error ?? "保存失败");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  }, [ops, saveId]);

  function push(op: Op): void {
    // 改动方案 = 换一次动作：清掉上一次的核对结果与幂等键
    setOps((prev) => [...prev, op]);
    setPreview(null);
    setResult(null);
    setPhase("idle");
    setMessage("");
    setIdemKey(newKey());
  }

  function reset(): void {
    setOps([]);
    setPreview(null);
    setResult(null);
    setPhase("idle");
    setMessage("");
    setIdemKey(newKey());
  }

  // ── 未启用：只提供「核对并启用」 ──
  if (!enabled) {
    return (
      <section aria-label="组织扩展启用" className="mt-8 border border-[var(--color-gold)]/40 p-4">
        <h2 className="text-base font-medium tracking-widest">核对并启用组织扩展</h2>
        <p className="mt-2 text-sm text-[var(--color-ink-soft)]">
          这一步只做<strong>技术映射</strong>：把旧名册的人物、职务、归属转成带稳定 ID 的组织数据，
          供后续任职与派单使用。<strong>不新增任职、权力或额度</strong>；
          P1a 里显示的后宫身份不会因此变成真实任职。旧档不迁移也能继续玩，只是没有这层管理。
        </p>
        <div className="mt-3 flex flex-wrap gap-2 text-sm">
          <button type="button" onClick={() => { reset(); push({ op: "enable-org-ext" }); void preview0([{ op: "enable-org-ext" }]); }}
            className="border border-[var(--color-gold)] px-3 py-1.5 hover:bg-[var(--color-gold)]/10">
            核对技术映射
          </button>
          <button type="button" disabled={!preview || !preview.executory || ops.length === 0}
            onClick={() => void apply()}
            className="border border-[var(--color-gold)]/60 px-3 py-1.5 disabled:opacity-40">
            确认启用
          </button>
        </div>
        <PhaseLine phase={phase} message={message} />
        {preview?.techMapping && (
          <div className="mt-3 text-sm">
            <p>映射清单：组织 {preview.techMapping.units} · 岗位 {preview.techMapping.positions} · 人物 {preview.techMapping.characters} · 任职 {preview.techMapping.appointments}</p>
            <ul className="mt-1 list-disc pl-5 text-xs text-[var(--color-ink-soft)]">
              {preview.techMapping.notes.map((n) => <li key={n}>{n}</li>)}
            </ul>
          </div>
        )}
        <BlockerList blockers={preview?.blockers ?? []} />
        {result?.kind === "enable" && (
          result.voided
            ? (
              <p className="mt-2 text-sm text-[var(--color-cinnabar)]">
                启用回执已失效：这次启用已被撤销，当前仍未启用。
                {result.voidedReason ? `（${result.voidedReason}）` : ""}
                按最新版本重新核对后可再次提交。
              </p>
            )
            : <p className="mt-2 text-sm text-[var(--color-gold)]">已启用。刷新后可在此页管理任职与职权。</p>
        )}
      </section>
    );
  }

  // ── 已启用：提出变更 ──
  const charOptions = characters.filter((c) => c.status === "active");
  const posOptions = positions.filter((p) => units.find((u) => u.id === p.unitId)?.status !== "archived");

  return (
    <section aria-label="组织与职权管理" className="mt-8 border border-[var(--color-gold)]/40 p-4">
      <h2 className="text-base font-medium tracking-widest">组织与职权管理</h2>
      <p className="mt-1 text-xs text-[var(--color-ink-soft)]">
        组织版本 {orgRevision ?? "—"} · 存档版本 {saveVersion}。所有变更先核对、再执行；
        执行前不会显示为已成功。
      </p>

      {props.draft && (
        <p className="mt-2 border-l-2 border-[var(--color-gold)] pl-2 text-xs text-[var(--color-ink-soft)]">
          有未完成草稿（{props.draft.ops.length} 项）{props.draftStale ? "，且已过期：版本变过，须重新核对" : ""}。草稿不生效。
        </p>
      )}

      <div className="mt-4 grid gap-3 md:grid-cols-2">
        <UnassignForm live={live} charName={charName} posName={posName} units={units} positions={positions}
          charOptions={charOptions} onSubmit={push} />
        <AssignForm charOptions={charOptions} posOptions={posOptions} unitName={unitName} onSubmit={push} />
        <PrimaryForm live={live} charName={charName} posName={posName} onSubmit={push} />
        <AuthorityForm onSubmit={push} />
      </div>

      {ops.length > 0 && (
        <div className="mt-4 border-t border-[var(--color-gold)]/30 pt-3">
          <h3 className="text-sm font-medium">待执行方案（{ops.length} 项）</h3>
          <ol className="mt-1 list-decimal pl-5 text-sm">
            {ops.map((op, i) => <li key={`${op.op}-${i}`}>{describe(op, charName, posName, unitName)}</li>)}
          </ol>
          <div className="mt-2 flex flex-wrap gap-2 text-sm">
            <button type="button" onClick={() => void preview0(ops)}
              className="border border-[var(--color-gold)] px-3 py-1.5 hover:bg-[var(--color-gold)]/10">
              核对差异与影响
            </button>
            <button type="button" onClick={() => void saveDraft()}
              className="border border-[var(--color-gold)]/40 px-3 py-1.5 hover:bg-[var(--color-gold)]/10">
              存为草稿
            </button>
            <button type="button" disabled={!preview?.executory || phase === "applying"} onClick={() => void apply()}
              className="border border-[var(--color-gold)]/60 px-3 py-1.5 disabled:opacity-40">
              执行
            </button>
            <button type="button" onClick={reset} className="px-2 py-1.5 text-[var(--color-ink-soft)]">清空</button>
          </div>
        </div>
      )}

      <PhaseLine phase={phase} message={message} />

      {preview && (
        <div className="mt-3 text-sm">
          <p>
            分类：实质职权 {preview.classification.counts["authority-substantive"] ?? 0} ·
            任免 {preview.classification.counts["position-change"] ?? 0} ·
            微调 {preview.classification.counts["authority-tweak"] ?? 0} ·
            未定 {preview.classification.counts["structural-undefined"] ?? 0}
          </p>
          <p className="text-xs text-[var(--color-ink-soft)]">
            {preview.classification.dice
              ? "本批含判定项：执行时掷一次（DC14，党争≥60 时 +1），并推进一旬。封驳则本职不变，党争与人物影响照常入账。"
              : "本批为微调/结构性变更：不掷骰、不推进回合。"}
          </p>
          {preview.handover && preview.handover.taskPlan.some((t) => t.requiresReview) && (
            <div className="mt-2 border-l-2 border-[var(--color-cinnabar)] pl-2 text-xs">
              <p>仍需按原职权重验（人物仍在任，但原职权来源已撤或旧档未记录）：</p>
              <ul className="list-disc pl-4">
                {preview.handover.taskPlan.filter((t) => t.requiresReview).map((t) => (
                  <li key={t.id}>{t.id} {t.title} → {t.to}</li>
                ))}
              </ul>
            </div>
          )}
          {preview.handover && preview.handover.leaving.length > 0 && (
            <div className="mt-2 border-l-2 border-[var(--color-gold)] pl-2 text-xs">
              <p>将离开：{preview.handover.leaving.map((l) => `${l.engineName}（${l.reason}）`).join("、")}</p>
              {preview.handover.taskPlan.length > 0 && (
                <div>
                  <p>在办去向（执行后按此落定）：</p>
                  <ul className="list-disc pl-4">
                    {preview.handover.taskPlan.map((t) => (
                      <li key={t.id}>{t.id} {t.title} → {t.to}</li>
                    ))}
                  </ul>
                </div>
              )}
              {preview.handover.handoverTo
                ? <p>统一交：{preview.handover.handoverTo}</p>
                : preview.handover.handoverTo === null && preview.handover.taskPlan.some((t) => t.to.includes("待圣裁"))
                  ? <p>未指定接班人：无人接的件按规则挂待圣裁（可在上面选「交接对象」改派）</p>
                  : null}
            </div>
          )}
        </div>
      )}

      <BlockerList blockers={preview?.blockers ?? []} />

      {result && (
        <div className="mt-3 border border-[var(--color-gold)]/40 p-3 text-sm">
          <p>
            {result.voided
              ? "该回执已失效：这次动作已被撤销，下面只是历史记录，不代表当前已生效。"
              : result.applied === false
                ? `判定「${result.verdict?.结果 ?? ""}」封驳：本职未行，党争与人物影响已入账。`
                : `已生效${result.verdict ? `（判定「${result.verdict.结果}」）` : ""}。`}
          </p>
          {result.voided && (
            <p className="mt-1 text-xs">
              {result.voidedReason ?? "这次动作已被撤销。"}
              待执行方案已保留：按最新版本重新核对后，再决定是否重新提交。
            </p>
          )}
          {result.handover && !result.voided && result.handover.movedTasks.length > 0 && (
            <p className="text-xs">在办已转给 {result.handover.handoverTo}：{result.handover.movedTasks.join("、")}</p>
          )}
          {result.handover && !result.voided && (result.handover.vacatedTasks?.length ?? 0) > 0 && (
            <p className="text-xs">
              无人接的在办已挂待圣裁：{result.handover.vacatedTasks!.join("、")}（可在起居注与待圣裁里看到）
            </p>
          )}
          {result.notes && result.notes.length > 0 && (
            <ul className="mt-1 list-disc pl-5 text-xs text-[var(--color-ink-soft)]">
              {result.notes.map((n) => <li key={n}>{n}</li>)}
            </ul>
          )}
          <p className="mt-1 text-xs text-[var(--color-ink-soft)]">
            {result.voided ? "当前状态与版本已刷新；请重新核对后再执行。" : "刷新页面可看到最新任职与权限。"}
          </p>
        </div>
      )}
    </section>
  );
}

function PhaseLine({ phase, message }: { phase: Phase; message: string }) {
  if (phase === "idle" && !message) return null;
  return (
    <p className={`mt-2 text-sm ${STATE_STYLE[phase]}`}>
      {PHASE_LABEL[phase]}{message ? `：${message}` : ""}
    </p>
  );
}

function BlockerList({ blockers }: { blockers: string[] }) {
  if (blockers.length === 0) return null;
  return (
    <ul className="mt-2 list-disc pl-5 text-sm text-[var(--color-cinnabar)]">
      {blockers.map((b) => <li key={b}>{b}</li>)}
    </ul>
  );
}

function UnassignForm({ live, charName, posName, units, positions, charOptions, onSubmit }: {
  live: ExtAppointment[]; charName: Map<string, string>; posName: Map<string, string>;
  units: ExtUnit[]; positions: ExtPosition[]; charOptions: ExtCharacter[];
  onSubmit: (op: Op) => void;
}) {
  const [appt, setAppt] = useState("");
  const [handover, setHandover] = useState("");
  const chosen = live.find((a) => a.id === appt);
  return (
    <fieldset className="border border-[var(--color-gold)]/25 p-3">
      <legend className="px-1 text-sm">免去某一职（保留其余任职）</legend>
      <label className="mt-1 block text-xs text-[var(--color-ink-soft)]">
        任职
        <select aria-label="选择要免去的任职" value={appt} onChange={(e) => setAppt(e.target.value)}
          className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1 text-sm">
          <option value="">（选择）</option>
          {live.map((a) => {
            const pos = positions.find((p) => p.id === a.positionId);
            return <option key={a.id} value={a.id}>
              {charName.get(a.characterId) ?? a.characterId} · {posName.get(a.positionId) ?? a.positionId}
              （{units.find((u) => u.id === pos?.unitId)?.name ?? "?"}）
            </option>;
          })}
        </select>
      </label>
      <label className="mt-2 block text-xs text-[var(--color-ink-soft)]">
        交接对象（若此人因此离开且有在办，必须指定）
        <select aria-label="交接对象" value={handover} onChange={(e) => setHandover(e.target.value)}
          className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1 text-sm">
          <option value="">（不交接）</option>
          {charOptions.filter((c) => c.id !== chosen?.characterId)
            .map((c) => <option key={c.id} value={c.engineName}>{c.engineName}</option>)}
        </select>
      </label>
      <button type="button" disabled={!appt}
        onClick={() => onSubmit({ op: "unassign", appointmentId: appt, ...(handover ? { handoverTo: handover } : {}) })}
        className="mt-2 border border-[var(--color-gold)]/50 px-3 py-1 text-sm disabled:opacity-40">
        加入方案
      </button>
    </fieldset>
  );
}

function AssignForm({ charOptions, posOptions, unitName, onSubmit }: {
  charOptions: ExtCharacter[]; posOptions: ExtPosition[]; unitName: Map<string, string>;
  onSubmit: (op: Op) => void;
}) {
  const [who, setWho] = useState("");
  const [pos, setPos] = useState("");
  return (
    <fieldset className="border border-[var(--color-gold)]/25 p-3">
      <legend className="px-1 text-sm">任一项职（已有其他在任即为兼任）</legend>
      <label className="mt-1 block text-xs text-[var(--color-ink-soft)]">
        人物
        <select aria-label="选择人物" value={who} onChange={(e) => setWho(e.target.value)}
          className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1 text-sm">
          <option value="">（选择）</option>
          {charOptions.map((c) => <option key={c.id} value={c.id}>{c.engineName}</option>)}
        </select>
      </label>
      <label className="mt-2 block text-xs text-[var(--color-ink-soft)]">
        岗位
        <select aria-label="选择岗位" value={pos} onChange={(e) => setPos(e.target.value)}
          className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1 text-sm">
          <option value="">（选择）</option>
          {posOptions.map((p) => <option key={p.id} value={p.id}>{unitName.get(p.unitId) ?? "?"} · {p.name}</option>)}
        </select>
      </label>
      <button type="button" disabled={!who || !pos}
        onClick={() => onSubmit({ op: "assign", characterId: who, positionId: pos })}
        className="mt-2 border border-[var(--color-gold)]/50 px-3 py-1 text-sm disabled:opacity-40">
        加入方案
      </button>
    </fieldset>
  );
}

function PrimaryForm({ live, charName, posName, onSubmit }: {
  live: ExtAppointment[]; charName: Map<string, string>; posName: Map<string, string>;
  onSubmit: (op: Op) => void;
}) {
  // 只有兼任的人才需要选主职（唯一任职自动是主职）
  const multi = useMemo(() => {
    const byChar = new Map<string, ExtAppointment[]>();
    for (const a of live) byChar.set(a.characterId, [...(byChar.get(a.characterId) ?? []), a]);
    return [...byChar].filter(([, list]) => list.length > 1);
  }, [live]);
  const [who, setWho] = useState("");
  const list = multi.find(([id]) => id === who)?.[1] ?? [];
  const [appt, setAppt] = useState("");
  return (
    <fieldset className="border border-[var(--color-gold)]/25 p-3">
      <legend className="px-1 text-sm">指定兼容投影的主职</legend>
      {multi.length === 0
        ? <p className="text-xs text-[var(--color-ink-soft)]">当前没有兼任的人，无需指定。</p>
        : <>
          <label className="mt-1 block text-xs text-[var(--color-ink-soft)]">
            兼任者
            <select aria-label="兼任者" value={who} onChange={(e) => { setWho(e.target.value); setAppt(""); }}
              className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1 text-sm">
              <option value="">（选择）</option>
              {multi.map(([id, l]) => <option key={id} value={id}>{charName.get(id)}（{l.length} 职）</option>)}
            </select>
          </label>
          <label className="mt-2 block text-xs text-[var(--color-ink-soft)]">
            主职
            <select aria-label="主职" value={appt} onChange={(e) => setAppt(e.target.value)}
              className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1 text-sm">
              <option value="">（选择）</option>
              {list.map((a) => <option key={a.id} value={a.id}>{posName.get(a.positionId) ?? a.positionId}{a.primary ? "（当前主职）" : ""}</option>)}
            </select>
          </label>
          <button type="button" disabled={!who || !appt}
            onClick={() => onSubmit({ op: "change-primary", characterId: who, appointmentId: appt })}
            className="mt-2 border border-[var(--color-gold)]/50 px-3 py-1 text-sm disabled:opacity-40">
            加入方案
          </button>
        </>}
    </fieldset>
  );
}

/** 职权字段：只列 SPEC §2.21.3 定过的字段。未定字段不在这里出现（工单 §4「未知操作拒绝」）。 */
const FIELDS: { field: string; label: string; substantive: boolean; kind: "list" | "number" | "route" }[] = [
  { field: "piao_posts", label: "可票拟的职务", substantive: true, kind: "list" },
  { field: "nobot_posts", label: "只记录不叫醒的职掌", substantive: true, kind: "list" },
  { field: "duty_item", label: "便宜行事：每条上限（万两）", substantive: true, kind: "number" },
  { field: "duty_xun_org", label: "便宜行事：每旬每衙门上限", substantive: true, kind: "number" },
  { field: "duty_month", label: "便宜行事：全朝每月上限", substantive: true, kind: "number" },
  { field: "duty_tc_floor", label: "便宜行事：太仓低于此数即停", substantive: true, kind: "number" },
  { field: "duty_per_xun", label: "便宜行事：每旬最多结算几条", substantive: true, kind: "number" },
  { field: "liuzhong_turns", label: "留中几旬自动呈御前", substantive: false, kind: "number" },
  { field: "zou_due", label: "圣裁期限（旬）", substantive: false, kind: "number" },
  { field: "zou_per_xun", label: "每旬最多新进几件上奏", substantive: false, kind: "number" },
  { field: "hui_max", label: "会商最多几人", substantive: false, kind: "number" },
  { field: "hui_turns", label: "会商最长几旬", substantive: false, kind: "number" },
];

function AuthorityForm({ onSubmit }: { onSubmit: (op: Op) => void }) {
  const [field, setField] = useState(FIELDS[0]!.field);
  const [value, setValue] = useState("");
  const spec = FIELDS.find((f) => f.field === field)!;
  return (
    <fieldset className="border border-[var(--color-gold)]/25 p-3">
      <legend className="px-1 text-sm">调整职权或流程参数</legend>
      <label className="mt-1 block text-xs text-[var(--color-ink-soft)]">
        字段
        <select aria-label="职权字段" value={field} onChange={(e) => { setField(e.target.value); setValue(""); }}
          className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1 text-sm">
          {FIELDS.map((f) => <option key={f.field} value={f.field}>
            {f.label}{f.substantive ? "（实质：须判定）" : "（微调：不掷骰）"}
          </option>)}
        </select>
      </label>
      <label className="mt-2 block text-xs text-[var(--color-ink-soft)]">
        {spec.kind === "list" ? "值（逗号分隔）" : "值（数字）"}
        <input aria-label="职权值" value={value} onChange={(e) => setValue(e.target.value)}
          className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1 text-sm" />
      </label>
      <button type="button" disabled={!value.trim()}
        onClick={() => {
          const parsed = spec.kind === "list"
            ? value.split(/[,，]/).map((s) => s.trim()).filter(Boolean)
            : Number(value);
          if (spec.kind === "number" && !Number.isFinite(parsed as number)) return;
          onSubmit({ op: "set-authority", field, value: parsed as string[] | number });
          setValue("");
        }}
        className="mt-2 border border-[var(--color-gold)]/50 px-3 py-1 text-sm disabled:opacity-40">
        加入方案
      </button>
      <p className="mt-1 text-xs text-[var(--color-ink-soft)]">
        实质字段会按 DC14 判定并推进一旬；封驳则职权不变，党争与人物影响照常入账。
      </p>
    </fieldset>
  );
}

function describe(op: Op, charName: Map<string, string>, posName: Map<string, string>, unitName: Map<string, string>): string {
  switch (op.op) {
    case "enable-org-ext":
      return "首次技术启用（只保全旧语义）";
    case "unassign":
      return `免去任职 ${posName.get(op.appointmentId) ?? op.appointmentId}${op.handoverTo ? `，在办交 ${charName.get(op.handoverTo) ?? op.handoverTo}` : ""}`;
    case "assign":
      return `任 ${charName.get(op.characterId) ?? op.characterId} 为 ${posName.get(op.positionId) ?? op.positionId}`;
    case "change-primary":
      return `指定 ${charName.get(op.characterId) ?? op.characterId} 的主职`;
    case "set-authority":
      return `改职权 ${op.field} → ${Array.isArray(op.value) ? op.value.join("、") : op.value}`;
  }
  void unitName;
}

/** 16 字节随机键，够避免碰撞，也不超出接口 64 字符上限。 */
function newKey(): string {
  const bytes = new Uint8Array(8);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
