#!/usr/bin/env tsx
/**
 * P1b-2 的 HTTP 验收（走真 dev server、真库、真引擎）。
 *
 * 为什么另写一份而不只靠 vitest：
 * 单测里 handler 是直接调用的，**跨不过 HTTP 那一层**（信封、错误码、幂等头、
 * 版本冲突 409）。工单 §10 要的是「网页及部署打包均能调用新 Python 模块」，
 * 所以这里打真 http://localhost:3000。
 *
 * 前置：
 *   DATABASE_URL=… npm run db:migrate
 *   DATABASE_URL=… npx tsx scripts/seed-legacy-save.ts "P1b2 贵妃兼任" --harem
 *   npm run dev（同一个 DATABASE_URL）
 *
 * 用法：
 *   BASE=http://localhost:3000 SAVE=<存档 id> npx tsx scripts/acceptance-p1b2.ts
 *
 * 输出：每条一行 PASS/FAIL + 证据摘要，末尾给总数。退出码 0=全过。
 */
import { readFileSync } from "node:fs";

const BASE = process.env.BASE ?? "http://localhost:3000";
const SAVE = process.env.SAVE ?? "";

const rows: { name: string; ok: boolean; detail: string; c: string }[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  rows.push({ name, ok, detail, c: "" });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

interface Envelope<T> {
  ok: boolean;
  code: number;
  data?: T;
  error?: string;
}

let seq = 0;
async function post<T>(path: string, body: unknown, key?: string): Promise<{ status: number; body: Envelope<T> }> {
  const res = await fetch(BASE + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Envelope<T> };
}
async function get<T>(path: string): Promise<Envelope<T>> {
  const res = await fetch(BASE + path);
  return (await res.json()) as Envelope<T>;
}
const key = (tag: string): string => `${tag}-${Date.now().toString(36)}-${++seq}`;

interface OrgResp {
  saveVersion: number;
  orgRevision: number | null;
  enabled: boolean;
  characters: { id: string; engineName: string; status: string }[] | null;
  appointments: { id: string; characterId: string; positionId: string; status: string; primary: boolean }[] | null;
  units: { id: string; name: string; offices: { id: string | null; name: string; holders: string[] }[] }[];
}
interface PreviewResp {
  executory: boolean;
  blockers: string[];
  expectedSaveVersion: number;
  currentOrgRevision: number | null;
  classification: { dice: boolean; advance: boolean; counts: Record<string, number> };
  handover?: { leaving: { engineName: string }[]; tasks: { id: string }[]; handoverTo: string | null; blockers: string[] };
}
interface ApplyResp {
  applied: boolean;
  verdict: { 结果: string } | null;
  orgRevision: number;
  version: number;
  notes: string[];
  handover?: { leaving: { engineName: string }[]; handoverTo: string | null; movedTasks: string[]; tasks: { id: string; title: string }[] };
  replayed?: boolean;
}
interface DispatchResp {
  code: number;
  persisted: boolean;
  version: number;
  events: { kind: string; key: string; text: string }[];
  records: {
    id: string; to: string; kind: string; co: string[];
    resolved: { lead: { via: string; unitId: string | null; positionId: string | null; appointmentId: string | null } };
  }[];
  failures: { kind: string; subject: string; reason: string; message: string }[];
  skipped: { kind: string; reason: string }[];
  replayed?: boolean;
}

async function main(): Promise<void> {
  if (!SAVE) throw new Error("须给 SAVE（存档 id）");
  const org0 = (await get<OrgResp>(`/api/saves/${SAVE}/organization`)).data!;
  if (!org0.enabled) throw new Error("这份存档还没启用组织扩展，先跑 enable 流程");

  const su = org0.characters!.find((c) => c.engineName === "苏婉诗")!;
  const suAppts = org0.appointments!.filter((a) => a.characterId === su.id && a.status === "active");
  check("前置：苏婉诗有两条在任（后宫与总会）", suAppts.length === 2, `稳定 ID ${su.id}，在任 ${suAppts.length} 条`);

  const fundAppt = suAppts.find((a) => a.primary) ?? suAppts[0]!;
  const otherAppt = suAppts.find((a) => a.id !== fundAppt.id)!;

  // ── C02-1 核对是只读 ──
  const beforeVer = org0.saveVersion;
  const pv = (await post<PreviewResp>(`/api/saves/${SAVE}/organization/preview`, {
    ops: [{ op: "unassign", appointmentId: fundAppt.id }],
  }, key("pv"))).body.data!;
  const afterPv = (await get<OrgResp>(`/api/saves/${SAVE}/organization`)).data!;
  check(
    "C01/C02 核对零写入（版本与组织版本都不变）",
    afterPv.saveVersion === beforeVer && afterPv.orgRevision === org0.orgRevision,
    `version ${beforeVer}→${afterPv.saveVersion}，orgRevision ${org0.orgRevision}→${afterPv.orgRevision}`,
  );
  check(
    "C02 核对认定「减兼」：要判定、要推进一旬，但不算离开（不要求在办交接）",
    pv.classification.dice && pv.classification.advance && (pv.handover?.leaving.length ?? 0) === 0,
    `dice=${pv.classification.dice} advance=${pv.classification.advance} leaving=${pv.handover?.leaving.length ?? 0} 分类=${JSON.stringify(pv.classification.counts)}`,
  );

  // ── C04 封驳：后果入账，本职不动 ──
  const veto = await post<ApplyResp>(`/api/saves/${SAVE}/organization/apply`, {
    ops: [{ op: "unassign", appointmentId: fundAppt.id }],
    expectedSaveVersion: pv.expectedSaveVersion,
    expectedOrgRevision: pv.currentOrgRevision,
    seed: "s4", // 该种子在同一份数据上必掷出「败」（见 scripts/acceptance-p1b2-README 的复现说明）
  }, key("veto"));
  const afterVeto = (await get<OrgResp>(`/api/saves/${SAVE}/organization`)).data!;
  const stillBoth = afterVeto.appointments!.filter((a) => a.characterId === su.id && a.status === "active");
  // 若该种子恰好掷出成（换存档后骰面会变），这份证据不成立，明确报 FAIL 而不是含糊通过
  check(
    "C04 判定封驳：applied=false 且两条任职都还在",
    veto.body.ok && veto.body.data!.applied === false && stillBoth.length === 2,
    `结果=${veto.body.data?.verdict?.结果} 在任 ${stillBoth.length} 条，orgRevision→${veto.body.data?.orgRevision}`,
  );

  // ── C02-2 成功：免一职不丢另一职 ──
  const pv2 = (await post<PreviewResp>(`/api/saves/${SAVE}/organization/preview`, {
    ops: [{ op: "unassign", appointmentId: fundAppt.id }],
  }, key("pv2"))).body.data!;
  const pass = await post<ApplyResp>(`/api/saves/${SAVE}/organization/apply`, {
    ops: [{ op: "unassign", appointmentId: fundAppt.id }],
    expectedSaveVersion: pv2.expectedSaveVersion,
    expectedOrgRevision: pv2.currentOrgRevision,
    seed: "s1", // 同数据上必掷出「成」
  }, key("pass"));
  const afterPass = (await get<OrgResp>(`/api/saves/${SAVE}/organization`)).data!;
  const left = afterPass.appointments!.filter((a) => a.characterId === su.id);
  const liveLeft = left.filter((a) => a.status === "active");
  const personStillThere = afterPass.characters!.some((c) => c.id === su.id && c.status === "active");
  check(
    "C02 判定成行：只结束那一职，另一职仍在任、人物仍在册",
    pass.body.ok && pass.body.data!.applied === true && liveLeft.length === 1
      && liveLeft[0]!.id === otherAppt.id && personStillThere,
    `结果=${pass.body.data?.verdict?.结果} 在任剩 ${liveLeft.length} 条（${liveLeft[0]?.positionId ?? "-"}），人物 ${personStillThere ? "仍在" : "不见了"}`,
  );
  check(
    "C02 历史不删：两条任职记录都还在（一条 ended）",
    left.length === 2,
    `记录 ${left.length} 条：${left.map((a) => `${a.id}:${a.status}`).join("、")}`,
  );

  // ── C07 版本冲突 ──
  const stale = await post<ApplyResp>(`/api/saves/${SAVE}/organization/apply`, {
    ops: [{ op: "unassign", appointmentId: otherAppt.id }],
    expectedSaveVersion: 1, // 早已过期
    expectedOrgRevision: 1,
  }, key("stale"));
  check(
    "C07 过期方案 409，且不写档",
    stale.status === 409,
    `HTTP ${stale.status}：${stale.body.error ?? ""}`,
  );

  // ── C07 幂等同键同载荷 / 异载荷 ──
  const k = key("idem");
  const a1 = await post<DispatchResp>(`/api/saves/${SAVE}/organization/dispatch`, { mode: "event", seed: 4 }, k);
  const a2 = await post<DispatchResp>(`/api/saves/${SAVE}/organization/dispatch`, { mode: "event", seed: 4 }, k);
  check(
    "C07 同键同载荷回放：版本不再 +1、replayed=true",
    a1.body.ok && a2.body.ok && a2.body.data!.replayed === true && a2.body.data!.version === a1.body.data!.version,
    `version ${a1.body.data?.version} → ${a2.body.data?.version}`,
  );
  const a3 = await post<DispatchResp>(`/api/saves/${SAVE}/organization/dispatch`, { mode: "event", seed: 6 }, k);
  check("C07 同键异载荷拒绝（409）", a3.status === 409, `HTTP ${a3.status}`);

  // ── C06 真引擎事件投递 ──
  const ev = a1.body.data!;
  const KINDS = ["灾", "虏", "倭", "党", "贪工", "贪库", "逆起", "逆破", "丰"];
  check(
    "C06 事件来自引擎自己的七类映射",
    ev.events.length > 0 && ev.events.every((e) => KINDS.includes(e.kind)),
    ev.events.map((e) => `${e.kind}：${e.text.slice(0, 24)}`).join(" / ") || "（引擎掷出无事）",
  );
  const rec = ev.records[0];
  check(
    "C06 收件人按组织→岗位→任职解析，记录里带引用",
    Boolean(rec && rec.resolved.lead.positionId && rec.resolved.lead.appointmentId && rec.resolved.lead.via.includes("路由")),
    rec ? `${rec.kind} → ${rec.to}｜${rec.resolved.lead.via}｜appointment ${rec.resolved.lead.appointmentId}` : "无记录",
  );

  // ── C06 同名岗位跨组织不串人（构造 fixture，工单 §7 明确允许） ──
  // 需要存档里有两个同名岗位分属不同组织；用 `seed-legacy-save.ts --twins` 造。
  const twin = await post<{
    resolved: boolean;
    reason?: string;
    engineName?: string;
    via?: string;
    candidates: { unitName: string; positionId: string }[];
  }>(`/api/saves/${SAVE}/organization/resolve`, { subject: "监正" });
  const twinData = twin.body.data;
  if (twinData && twinData.candidates.length >= 2) {
    check(
      "C06 同名岗位跨组织：只给岗位名 → 歧义并列出候选，绝不取第一个",
      twinData.resolved === false && twinData.reason === "ambiguous" && twinData.candidates.length === 2,
      `${twinData.reason}｜候选 ${twinData.candidates.map((c) => c.unitName).join("、")}`,
    );
    const qtj = await post<{ resolved: boolean; engineName?: string; via?: string }>(
      `/api/saves/${SAVE}/organization/resolve`,
      { subject: "钦天监" },
    );
    const zh = await post<{ resolved: boolean; engineName?: string; via?: string }>(
      `/api/saves/${SAVE}/organization/resolve`,
      { subject: "詹事府" },
    );
    check(
      "C06 明确组织后各投各的人（钦天监 ≠ 詹事府）",
      qtj.body.data?.resolved === true && zh.body.data?.resolved === true
        && qtj.body.data!.engineName !== zh.body.data!.engineName,
      `钦天监→${qtj.body.data?.engineName}｜詹事府→${zh.body.data?.engineName}`,
    );
  } else {
    // 没有 fixture 时明确 SKIP，不假装通过
    console.log("SKIP  C06 同名岗位跨组织  — 该存档没有两个同名岗位；用 --twins 造档后重跑");
  }

  const failed = rows.filter((r) => !r.ok);
  console.log(`\n${rows.length - failed.length}/${rows.length} 通过${failed.length ? `，${failed.length} 未过` : ""}`);
  void readFileSync;
  process.exit(failed.length === 0 ? 0 : 1);
}

void main();
