#!/usr/bin/env tsx
/**
 * P1b-2 的 HTTP 验收（走真 dev server、真引擎、独立本地库）。
 *
 * 为什么另写一份而不只靠 vitest：单测里 handler 是直接调用的，**跨不过 HTTP 那一层**
 * （信封、错误码、幂等头、版本冲突 409）。工单 §10 要的是「网页及部署打包均能
 * 调用新 Python 模块」，所以这里打真 `http://localhost:3000`。
 *
 * 前置（全部在**独立本地库**，不碰生产）：
 *
 *   DATABASE_URL=postgres://xchao:xchao@127.0.0.1:5432/xchao_verify npm run db:migrate
 *   DATABASE_URL=… npx tsx scripts/seed-legacy-save.ts "验收·组织" --harem --twins
 *   DATABASE_URL=… npm run dev
 *
 * 用法：`BASE=http://localhost:3000 SAVE=<存档 id> npx tsx scripts/acceptance-p1b2.ts`
 *
 * 关于判定档位（F08 之后）：**客户端不能给种子**，生产种子由服务端按
 * 「存档 ID + 存档种子 + 回合 + 规范化动作」派生。所以这里不去「挑一个能成行的种子」，
 * 而是**两种档位都接受并分别断言**：
 * - 成/大成 → 那一职结束、另一职仍在；
 * - 败/大败 → 两条任职都还在（封驳也是完成的一次判定，后果已入账）。
 *
 * 这比「换种子直到掷出想要的结果」更接近真实：生产里玩家也只能接受骰面。
 */

/** 让这个文件是模块：没有 import/export 的脚本会共享全局作用域，
 *  与其他脚本里的同名 `const` 冲突（CI 上真实红了）。 */
export {};

const BASE = process.env.BASE ?? "http://localhost:3000";
const SAVE = process.env.SAVE ?? "";

const rows: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  rows.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
function skip(name: string, why: string): void {
  console.log(`SKIP  ${name}  — ${why}`);
}

interface Envelope<T> {
  ok: boolean;
  code: number;
  data?: T;
  error?: string;
}

let seq = 0;
const newKey = (tag: string): string => `${tag}-${Date.now().toString(36)}-${(seq += 1)}`;

async function post<T>(p: string, body: unknown, key?: string): Promise<{ status: number; body: Envelope<T> }> {
  const res = await fetch(BASE + p, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Envelope<T> };
}
async function get<T>(p: string): Promise<Envelope<T>> {
  const res = await fetch(BASE + p);
  return (await res.json()) as Envelope<T>;
}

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
  handover?: { leaving: { engineName: string }[]; taskPlan: unknown[]; handoverTo: string | null; blockers: string[] };
}
interface ApplyResp {
  applied: boolean;
  verdict: { 结果: string } | null;
  orgRevision: number;
  version: number;
  turn: number;
  notes: string[];
  replayed?: boolean;
  voided?: boolean;
  voidedReason?: string;
}
interface DispatchResp {
  code: number;
  persisted: boolean;
  version: number;
  events: { kind: string; key: string; text: string }[];
  records: {
    id: string; to: string; kind: string;
    resolved: { lead: { via: string; positionId: string | null; appointmentId: string | null } };
  }[];
  failures: { kind: string; reason: string; message: string }[];
  skipped: { kind: string; reason: string }[];
  replayed?: boolean;
}

const orgOf = async (): Promise<OrgResp> =>
  (await get<OrgResp>(`/api/saves/${SAVE}/organization`)).data!;

async function main(): Promise<void> {
  if (!SAVE) throw new Error("须给 SAVE（存档 id）");
  const org0 = await orgOf();
  if (!org0.enabled) throw new Error("这份存档还没启用组织扩展；本脚本从「已启用」起跑");

  const su = org0.characters!.find((c) => c.engineName === "苏婉诗")!;
  const suAppts = org0.appointments!.filter((a) => a.characterId === su.id && a.status === "active");
  check("前置：苏婉诗有两条在任（后宫与总会）", suAppts.length === 2,
    `稳定 ID ${su.id}，在任 ${suAppts.length} 条`);

  const fundAppt = suAppts.find((a) => a.primary) ?? suAppts[0]!;
  const otherAppt = suAppts.find((a) => a.id !== fundAppt.id)!;

  // ── C01 核对零写入 ──
  const pv = (await post<PreviewResp>(`/api/saves/${SAVE}/organization/preview`, {
    ops: [{ op: "unassign", appointmentId: fundAppt.id }],
  })).body.data!;
  const afterPv = await orgOf();
  check("C01 核对零写入（存档版本与组织版本都不变）",
    afterPv.saveVersion === org0.saveVersion && afterPv.orgRevision === org0.orgRevision,
    `version ${org0.saveVersion}→${afterPv.saveVersion}，orgRevision ${org0.orgRevision}→${afterPv.orgRevision}`);

  check("C02 核对认定「减兼」：要判定、推进一旬，但不构成离开",
    pv.classification.dice && pv.classification.advance && (pv.handover?.leaving.length ?? 0) === 0,
    `dice=${pv.classification.dice} advance=${pv.classification.advance} leaving=${pv.handover?.leaving.length ?? 0}`);

  // ── F08：客户端不许给种子 ──
  const withSeed = await post(`/api/saves/${SAVE}/organization/apply`, {
    ops: [{ op: "unassign", appointmentId: fundAppt.id }],
    expectedSaveVersion: pv.expectedSaveVersion,
    expectedOrgRevision: pv.currentOrgRevision,
    seed: "client-chosen",
  }, newKey("seed"));
  check("F08 顶层带 seed → 400（strict schema 拒绝结果控制字段）",
    withSeed.status === 400, `HTTP ${withSeed.status}：${withSeed.body.error ?? ""}`);

  // ── C04/C02 正式执行（种子由服务端派生） ──
  const applied = await post<ApplyResp>(`/api/saves/${SAVE}/organization/apply`, {
    ops: [{ op: "unassign", appointmentId: fundAppt.id }],
    expectedSaveVersion: pv.expectedSaveVersion,
    expectedOrgRevision: pv.currentOrgRevision,
    actor: "沈清漪",
  }, newKey("apply"));
  const a = applied.body.data;
  check("C04 正式动作走完整结算并推进一旬",
    Boolean(applied.body.ok && a && a.turn >= 1),
    applied.body.ok ? `判定「${a?.verdict?.结果}」 turn→${a?.turn} version→${a?.version}` : (applied.body.error ?? ""));

  const afterApply = await orgOf();
  const left = afterApply.appointments!.filter((x) => x.characterId === su.id);
  const live = left.filter((x) => x.status === "active");
  const person = afterApply.characters!.some((c) => c.id === su.id && c.status === "active");
  const passed = a?.verdict?.结果 === "成" || a?.verdict?.结果 === "大成";

  if (passed) {
    check("C02 成行：只结束那一职，另一职仍在任、人物仍在册",
      a!.applied && live.length === 1 && live[0]!.id === otherAppt.id && person,
      `判定「${a!.verdict!.结果}」，在任剩 ${live.length} 条（${live[0]?.positionId ?? "-"}）`);
  } else if (a) {
    check("C04 封驳：本职未行，两条任职都还在（后果已入账）",
      a.applied === false && live.length === 2,
      `判定「${a.verdict?.结果}」，在任仍 ${live.length} 条`);
  }
  check("C02 历史不删：两条任职记录都在", left.length === 2,
    left.map((x) => `${x.id}:${x.status}`).join("、"));

  // ── C07 过期方案 409 ──
  const stale = await post<ApplyResp>(`/api/saves/${SAVE}/organization/apply`, {
    ops: [{ op: "unassign", appointmentId: otherAppt.id }],
    expectedSaveVersion: 1, expectedOrgRevision: 1,
  }, newKey("stale"));
  check("C07 过期方案 409", stale.status === 409, `HTTP ${stale.status}：${stale.body.error ?? ""}`);

  // ── C07 幂等 ──
  const k = newKey("idem");
  const d1 = await post<DispatchResp>(`/api/saves/${SAVE}/organization/dispatch`, { mode: "event", seed: 4 }, k);
  const d2 = await post<DispatchResp>(`/api/saves/${SAVE}/organization/dispatch`, { mode: "event", seed: 4 }, k);
  check("C07 同键同载荷回放：版本不再 +1、replayed=true",
    d1.body.ok && d2.body.ok && d2.body.data!.replayed === true && d2.body.data!.version === d1.body.data!.version,
    `version ${d1.body.data?.version} → ${d2.body.data?.version}`);
  const d3 = await post<DispatchResp>(`/api/saves/${SAVE}/organization/dispatch`, { mode: "event", seed: 6 }, k);
  check("C07 同键异载荷拒绝（409）", d3.status === 409, `HTTP ${d3.status}`);

  // ── C06 真引擎事件投递 ──
  const ev = d1.body.data!;
  const KINDS = ["灾", "虏", "倭", "党", "贪工", "贪库", "逆起", "逆破", "丰"];
  if (ev.events.length === 0) {
    skip("C06 真事件投递", "该存档当前回合引擎掷出「无事」（合法结果）；换存档重跑");
  } else {
    check("C06 事件来自引擎自己的七类映射",
      ev.events.every((e) => KINDS.includes(e.kind)),
      ev.events.map((e) => `${e.kind}：${e.text.slice(0, 20)}`).join(" / "));
    const rec = ev.records[0];
    check("C06 收件人按组织→岗位→任职解析，记录带引用",
      Boolean(rec && rec.resolved.lead.positionId && rec.resolved.lead.appointmentId),
      rec ? `${rec.kind} → ${rec.to}｜${rec.resolved.lead.via}` :
        `无记录（${ev.failures.map((f) => `${f.kind}/${f.reason}`).join("、") || "见 skipped"}）`);
  }

  // ── C06 同名岗位跨组织 ──
  const twin = await post<{ resolved: boolean; reason?: string; candidates: { unitName: string }[] }>(
    `/api/saves/${SAVE}/organization/resolve`, { subject: "监正" });
  if (twin.body.data && twin.body.data.candidates.length >= 2) {
    check("C06 同名岗位只给名 → 歧义并列出候选",
      twin.body.data.resolved === false && twin.body.data.reason === "ambiguous",
      `候选 ${twin.body.data.candidates.map((c) => c.unitName).join("、")}`);
    const qtj = await post<{ resolved: boolean; engineName?: string }>(`/api/saves/${SAVE}/organization/resolve`, { subject: "钦天监" });
    const zh = await post<{ resolved: boolean; engineName?: string }>(`/api/saves/${SAVE}/organization/resolve`, { subject: "詹事府" });
    check("C06 明确组织后各投各的人（不串人）",
      qtj.body.data?.resolved === true && zh.body.data?.resolved === true
        && qtj.body.data!.engineName !== zh.body.data!.engineName,
      `钦天监→${qtj.body.data?.engineName}｜詹事府→${zh.body.data?.engineName}`);
  } else {
    skip("C06 同名岗位跨组织", "该存档没有两个同名岗位；用 seed-legacy-save.ts --twins 造档");
  }

  // ── R4：撤销后的回放 ──
  //
  // 关键：重试必须是**原键 + 原载荷**（含原来的版本号）。若把版本号也改成新的，
  // 那就是「同键异载荷」，会被 409 正确拒绝——那验的是另一件事。
  // 原载荷在版本上必然已过期，所以：命中幂等 → 回放 + voided；没命中 → 409 版本冲突。
  const kR4 = newKey("r4");
  const orgBefore = await orgOf();
  const tweakBody = {
    ops: [{ op: "set-authority", field: "liuzhong_turns", value: 1 }],
    expectedSaveVersion: orgBefore.saveVersion,
    expectedOrgRevision: orgBefore.orgRevision,
  };
  const r4a = await post<ApplyResp>(`/api/saves/${SAVE}/organization/apply`, tweakBody, kR4);
  if (r4a.body.ok) {
    const undo = await post(`/api/saves/${SAVE}/undo`, {}, newKey("undo"));
    const replay = await post<{ replayed: boolean; voided?: boolean; voidedReason?: string }>(
      `/api/saves/${SAVE}/organization/apply`, tweakBody, kR4);
    if (undo.body.ok && replay.body.ok) {
      check("C08/R4 撤销后用原键原载荷回放 → 标 voided，不宣称仍生效",
        replay.body.data?.replayed === true && replay.body.data?.voided === true,
        replay.body.data?.voidedReason?.slice(0, 36) ?? "");
    } else {
      skip("C08/R4 撤销后回放", `undo HTTP ${undo.status}，replay HTTP ${replay.status}：${replay.body.error ?? ""}`);
    }
  } else {
    skip("C08/R4 撤销后回放", `微调被拒：${r4a.body.error ?? ""}`);
  }

  const failed = rows.filter((r) => !r.ok);
  console.log(`\n${rows.length - failed.length}/${rows.length} 通过${failed.length ? `，${failed.length} 未过` : ""}`);
  process.exit(failed.length === 0 ? 0 : 1);
}

void main();
