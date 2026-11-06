import { eq, sql } from "drizzle-orm";

import { getDb } from "@/db";
import { eventLog, save } from "@/db/schema";
import { loadFiles, type Tx } from "@/engine-client/dir";
import { runInSave, type EngineKind } from "@/engine-client/run";
import { getSave } from "@/engine-client/saves";
import { updateActionRecord } from "@/lib/org/changes/undo-ledger";
import type { ActionReceipt } from "@/lib/org/changes/receipt";
import { PARSE_SYS, REPORT_SYS, parsePrompt, reportPrompt, type EngineMeta } from "@/prompts";
import { ambientSecrets, redactLog } from "@/lib/redact";
import { digest, templateReport } from "@/text/digest";
import { parseJsonWithRaw } from "@/text/jsonraw";
import {
  CONFIRM_RE,
  STATUS_RE,
  UNDO_RE,
  VETO_RE,
  renshiArgv,
  shangArgv,
  xbArgv,
  xbChuArgv,
  type WorldView,
} from "@/text/fastpath";
import { cn2num } from "@/text/numeral";
import { badNumbers, misplaced } from "@/text/numbers";
import { PlayError, validate } from "@/text/validate";
import { ModelUnavailableError } from "@/ai/openai-compatible";
import { hasRoute, runTask } from "@/ai/runTask";
import {
  OpenError,
  parseOpen,
  type OpenEstimate,
  type OpenPlan,
} from "@/ai/open-parse";
import { canonicalJson } from "@/text/canonical-json";

import { fetchEngineMeta } from "./meta";

/**
 * 下旨的编排：**本地快路径 → 模型解析 → 校验 → 结算 → 旬报**。
 *
 * 三条硬约束（SPEC §5.10、工单 §1.3）：
 * - **结算与旬报解耦**：先提交引擎结果（事务），再生成旬报。旬报失败不回滚结算——
 *   对应现系统「回合已推进但旬报没写成，不要再跑 act」的规矩。
 * - **编辑后以结构化动作提交，不再调模型**：`submitEdict` 收到 `action` 就直接用它的
 *   argv，跳过一切解析。
 * - **无 key 时整条链仍要能下旨**：解析退回本地正则 + 手动表单，旬报退回模板。
 *
 * 退出码沿用引擎：0 成／2 类型不支持／3 拒办／4 模型不可用／5 世外待票拟。
 */

export interface PreviewResult {
  /** local=本地正则；model=模型解析；cache=开放旨意缓存；manual=只能手填 */
  source: "local" | "model" | "cache" | "manual";
  route: string;
  argv: string[] | null;
  /** 解析出的结构化字段，供面板可编辑 */
  fields: Record<string, string> | null;
  estimate?: { dc: number | null; note: string };
  rejectReason?: string;
  /** 模型不可用时给界面的话术 */
  degraded?: string;
  /** 开放旨意的拆解结果与预估价（route === "open" 时） */
  open?: {
    plan: OpenPlan;
    estimate: OpenEstimate;
    retries: number;
    cached: boolean;
  };
  ms: number;
}

export interface SubmitResult {
  code: number;
  res: unknown;
  report: string;
  reportSrc: "model" | "template" | "none";
  logLine: string | null;
  version: number;
  persisted: boolean;
  ms: number;
  /** 旬报被数字校验挡下的原因（有就说明用了模板兜底） */
  reportRejected?: string;
  dirtyOnError?: boolean;
  ledgerVersion?: number;
  receipt?: ActionReceipt | null;
  eventLogSeq?: number;
  [field: string]: unknown;
}

/** 手动表单的空白模板：降级时总得给出可填的字段，否则提示「在下面手填」而下面什么都没有。 */
export const BLANK_FIELDS: Record<string, string> = {
  type: "拨款",
  target: "",
  amount: "",
  actor: "",
  src: "",
  note: "",
};

/**
 * 开放旨意的 plan → 可编辑字段。
 *
 * `plan` 本身是嵌套 JSON（ops 数组），不适合摊成 `--flag` 表；这里只把**顶层的
 * 三个可编辑项**（题名、主办、原语条数）摊出来，原语明细仍以 `_plan` 原文保存，
 * 提交时整份 `--plan` 送回去——否则面板一编辑就会把 ops 弄丢。
 */
export function planToFields(plan: OpenPlan): Record<string, string> {
  return {
    title: plan.title ?? "",
    actor: plan.actor ?? "",
    ops: String(plan.ops?.length ?? 0),
    _plan: JSON.stringify(plan),
  };
}

/** 字段改回 plan：把编辑过的 title/actor 盖回去，ops 一律用原文（不让编辑毁掉原语）。 */
export function fieldsToPlan(fields: Record<string, string>): OpenPlan | null {
  const raw = fields["_plan"];
  if (!raw) return null;
  let plan: OpenPlan;
  try {
    plan = JSON.parse(raw) as OpenPlan;
  } catch {
    return null;
  }
  if (fields["title"]) plan.title = fields["title"];
  if (fields["actor"]) plan.actor = fields["actor"];
  return plan;
}

/** 存档 → 快路径要用的摘要。只取这条路径真正需要的键。 */
export function worldView(w: Record<string, any>, meta: EngineMeta, groups: Record<string, string> = {}): WorldView {
  const roster = (w["roster"] as { name: string; post: string }[] | undefined) ?? null;
  const posts: Record<string, string> = roster
    ? Object.fromEntries(roster.map((r) => [r.name, r.post]))
    : meta.roster;
  const ready: Record<string, number> = {};
  for (const [pv, units] of Object.entries((w["xiang"]?.units ?? {}) as Record<string, any[]>)) {
    ready[pv] = (units ?? []).filter((b) => (b.left ?? 0) <= 0).reduce((n, b) => n + (b.n ?? 0), 0);
  }
  // `w["prov"]` 是 {省名: {tax,grain,min,pop}}，不是数组——省名取它的键（插入序即引擎的省序）。
  // 引擎侧 `resolve_prov` 判的是 `t in w["prov"]`，所以这里取键就等价。
  const provMap = w["prov"] as Record<string, unknown> | undefined;
  const provs = provMap && typeof provMap === "object" ? Object.keys(provMap) : meta.provs;
  return {
    hasRoster: "roster" in w,
    hasZh: Boolean(w["zh"]),
    hasXiang: Boolean(w["xiang"]),
    posts,
    provs,
    provAlias: ALIAS,
    groups,
    rosterGone: (w["roster_gone"] as string[]) ?? [],
    xiangReady: ready,
    xiangDefaultActor: Object.keys(posts).find((n) => posts[n] === "兵部") ?? Object.keys(posts)[0] ?? null,
  };
}

/** 省名别名（照 `xiangbing.ALIAS`）。 */
const ALIAS: Record<string, string> = {
  浙闽: "浙江",
  浙: "浙江",
  两浙: "浙江",
  福建: "其余诸省",
  闽: "其余诸省",
  广东: "其余诸省",
  粤: "其余诸省",
  南直隶: "其余诸省",
  山东: "其余诸省",
  京畿: "北直隶",
  京师: "北直隶",
  宣府: "宣大",
  大同: "宣大",
};

/** 赏赐 groups（军镇/京营 → 省）。引擎侧可调，这里用缺省值。 */
const DEFAULT_GROUPS: Record<string, string> = {
  宣大: "宣大",
  宣府: "宣大",
  大同: "宣大",
  京营: "北直隶",
  蓟镇: "北直隶",
  京师: "北直隶",
};

/**
 * argv → 可编辑的结构化字段。
 *
 * `act` 是 `--flag value` 对，直接展开；但 `roster replace 旧 新 --by …` 里的
 * **旧/新是位置参数**，没有 flag 可挂。原先只收 `--` 开头的词，于是人事的
 * 两个位置参数被整段丢掉——一编辑就拼不回原命令。这里按 argv[0] 分派：
 * 位置参数一律存进 `_` 前缀的键，`fieldsToArgv` 认这几个键。
 */
export function argvToFields(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const head = argv[0] ?? "";

  if (head === "roster") {
    // ["roster", "replace", 旧, 新, "--by", 出处]
    if (argv[1]) out["op"] = argv[1];
    if (argv[2] !== undefined) out["_old"] = argv[2];
    if (argv[3] !== undefined) out["new"] = argv[3];
    for (let i = 4; i < argv.length; i += 1) {
      const tok = argv[i]!;
      if (!tok.startsWith("--")) continue;
      const key = tok.slice(2).replace(/-/g, "_");
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        out[key] = next;
        i += 1;
      } else {
        out[key] = "true";
      }
    }
    return out;
  }

  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (!tok.startsWith("--")) continue;
    const key = tok.slice(2).replace(/-/g, "_");
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      out[key] = "true";
    } else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

/**
 * 结构化字段 → argv。
 *
 * **不是只有 act。** 人事（`roster replace 旧 新 --by`）是位置参数，不是 `--flag value`，
 * 把它塞进 `act` 的键顺序里就全错了（会拼出 `act --type 户部 …` 这种废命令）。
 * 所以按 `route` 分派：
 *   - `act`（默认）→ 走 `--flag value`，与 `src/engine-client/act.ts` 同序；
 *   - `roster`      → 保留位置参数 `["roster", "replace", 旧, 新, "--by", 出处]`；
 *   - `status` / `undo` → 无参数命令；
 *   - `policy`      → `set` / `clear` / `turns`。
 */
export function fieldsToArgv(fields: Record<string, string>, route = "act"): string[] {
  if (route === "roster") {
    // 人事：位置参数不能被 `--flag` 化。`_post0` / `_post1` 存的是引擎认的原参数，
    // 面板编辑的是 `new`（接任者）与 `post`（职掌），旧任者原样送回去。
    const argv = ["roster", "replace", fields["_old"] ?? "", fields["new"] ?? ""];
    if (fields["by"]) argv.push("--by", fields["by"]);
    return argv;
  }
  if (route === "status" || route === "undo") return [route];
  if (route === "open") {
    // 开放旨意：原语明细不能从摊平的字段重建，必须用 `_plan` 原文
    const plan = fieldsToPlan(fields);
    if (!plan) return ["open"];
    const argv = ["open", "--plan", canonicalJson(plan)];
    if (fields["note"]) argv.push("--note", fields["note"]);
    return argv;
  }
  if (route === "policy") {
    const argv = ["policy"];
    for (const key of ["set", "clear", "turns"]) {
      const v = fields[key];
      if (v === undefined || v === null || v === "") continue;
      argv.push(`--${key}`, String(v));
    }
    return argv;
  }

  const ORDER = [
    "type",
    "target",
    "amount",
    "actor",
    "src",
    "need",
    "level",
    "mode",
    "post",
    "faction",
    "grain",
    "troops",
    "on_done",
    "from",
    "note",
  ];
  const argv = ["act"];
  for (const key of ORDER) {
    const v = fields[key];
    if (v === undefined || v === null || v === "") continue;
    argv.push(`--${key.replace(/_/g, "-")}`, String(v));
  }
  return argv;
}

async function loadWorld(saveId: string): Promise<Record<string, any> | null> {
  // 只读预览：只要 world.json；事务内那处 loadDir 仍然保留（writeDir 依赖整目录）。
  const dir = await loadFiles(getDb(), saveId, ["world.json"]);
  const raw = dir["world.json"];
  if (!raw) return null;
  return JSON.parse(raw.toString("utf8")) as Record<string, any>;
}

/**
 * 预览解析：**不写档、不推进**。
 *
 * 顺序照 SPEC §4.3：本地正则 → 未命中走 `parse` → 校验 → 给出结构化字段。
 */
export async function previewEdict(
  userId: string,
  saveId: string,
  text: string,
): Promise<PreviewResult> {
  const started = Date.now();
  const row = await getSave(userId, saveId);
  if (!row) throw new Error("存档不存在");

  const w = await loadWorld(saveId);
  if (!w) throw new Error("该存档还没有 world.json");
  const meta = await fetchEngineMeta();
  meta.hasXiang = Boolean(w["xiang"]);
  meta.abm = Boolean(w["abm"]);
  const view = worldView(w, meta, (w["shang"]?.groups as Record<string, string>) ?? DEFAULT_GROUPS);

  const done = (r: Partial<PreviewResult> & Pick<PreviewResult, "source" | "route" | "argv">): PreviewResult => ({
    // 字段要按 route 还原：人事是位置参数，不能套 act 的键序
    fields: r.argv ? argvToFields(r.argv) : null,
    ms: Date.now() - started,
    ...r,
  });

  const edict = text.trim();
  if (!edict) {
    return done({ source: "manual", route: "reject", argv: null, rejectReason: "未给旨意原文" });
  }

  // 1. 纯查询与撤销
  if (UNDO_RE.test(edict) && edict.length <= 12) return done({ source: "local", route: "undo", argv: [] });
  if (STATUS_RE.test(edict)) return done({ source: "local", route: "status", argv: [] });

  // 2. 人事 / 赏赐 / 募乡兵 / 乡兵出兵（本地正则，不调模型）
  //    人事不要求存档自带 roster 键：`play.run` 判的是 `"roster" in w`，
  //    但新局（`init`）根本没有这个键，那时 `roster_map` 会用引擎内置的 ROSTER 常量。
  //    若这里也要求有键，新局第一道人事旨意就永远走不到快路径——比 Python 还窄。
  const renshi = renshiArgv(view, edict);
  if (renshi) return done({ source: "local", route: "roster", argv: renshi });
  if (edict.includes("赏")) {
    const a = shangArgv(view, edict, cn2num);
    if (a) return done({ source: "local", route: "act", argv: a });
  }
  if (edict.includes("募") && edict.includes("兵")) {
    const a = xbArgv(view, edict, cn2num);
    if (a) return done({ source: "local", route: "act", argv: a });
  }
  if (edict.includes("乡兵")) {
    const a = xbChuArgv(view, edict, cn2num);
    if (a) return done({ source: "local", route: "act", argv: a });
  }

  // 3. 准驳（自动推进下的上奏、开放廷议）——要读 active，W4 的奏章箱接管入口，
  //    这里只做「认得出是准驳」的提示，不擅自结算
  if (edict.length <= 24 && (CONFIRM_RE.test(edict) || VETO_RE.test(edict))) {
    const pending = (w["active"] as { src?: string; k?: string; stage?: string }[] | undefined) ?? [];
    const zou = pending.filter((e) => e.src === "zou" && e.stage === "待圣裁");
    const tingyi = pending.filter((e) => e.src === "open" && e.k === "decide");
    if (zou.length || tingyi.length) {
      return done({
        source: "local",
        route: "decide",
        argv: null,
        estimate: { dc: null, note: "准驳走奏章箱（W4），此处不下旨" },
      });
    }
  }

  // 4. 模型解析；不可用则降级为手填
  const active = ((w["active"] as { id: string; t: string; k?: string; cost?: number }[]) ?? []).map((e) => ({
    id: e.id,
    t: e.t,
    k: e.k,
    cost: e.cost,
  }));

  const canParse = await hasRoute("parse").catch(() => false);
  const canOpen = Boolean(w["open_off"] !== true) && (await hasRoute("open_parse").catch(() => false));

  if (!canParse && !canOpen) {
    return {
      ...done({
        source: "manual",
        route: "act",
        argv: null,
        degraded: "还没配模型：可手填下面的结构化字段（本地快路径仍然可用）",
      }),
      // 手填必须有东西可填：给一张空白表，类型先填最常见的「拨款」。
      // 否则提示写着「在下面手填」、下面却什么都没有，玩家直接堵死。
      fields: { ...BLANK_FIELDS, note: edict },
    };
  }

  // 4a. 五类解析
  let fastErr: string | null = null;
  if (canParse) {
    try {
      const out = await runTask({
        taskKey: "parse",
        system: PARSE_SYS,
        user: parsePrompt(meta, active, edict),
        json: true,
        saveId,
        userId,
      });
      try {
        const j = parseJsonWithRaw(out.text).value;
        const v = validate(j, meta, edict, Boolean(w["abm"]));
        if (v.cmd === "reject") {
          fastErr = String((j as Record<string, any>)["why"] ?? "旨意含糊");
        } else {
          return done({
            source: "model",
            route: v.cmd,
            argv: v.argv,
            estimate: { dc: null, note: "预估以提交后的结算为准（同旨同种子结果不变）" },
          });
        }
      } catch (err) {
        fastErr = err instanceof PlayError ? err.message : err instanceof Error ? err.message : String(err);
      }
    } catch (err) {
      if (!canOpen) {
        return {
          ...done({
            source: "manual",
            route: "act",
            argv: null,
            degraded:
              err instanceof ModelUnavailableError
                ? "钦天监推演未成：可手填下面的结构化字段"
                : "解析出错：可手填下面的结构化字段",
          }),
          fields: { ...BLANK_FIELDS, note: edict },
        };
      }
    }
  }

  // 4b. 五类不行 → 开放旨意（SPEC §4.3 第 1 步、§2.12）
  if (canOpen) {
    try {
      const r = await parseOpen({ saveId, userId, edict, world: w });
      return done({
        source: r.cached ? "cache" : "model",
        route: "open",
        // 提交时以结构化 plan 走 open，不再调模型
        argv: ["open", "--plan", JSON.stringify(r.plan), "--note", edict],
        fields: planToFields(r.plan),
        open: {
          plan: r.plan,
          estimate: r.estimate,
          retries: r.retries,
          cached: r.cached,
        },
        estimate: {
          dc: r.estimate.dc,
          note: `预估 DC${r.estimate.dc}（${Object.entries(r.estimate.dc_parts)
            .map(([k, v]) => `${k}+${v}`)
            .join("、")}）；代价 ${r.estimate.cost}、收益 ${r.estimate.benefit}${
            r.estimate.factor !== 1 ? `，折 ${r.estimate.factor}` : ""
          }${r.estimate.pays.length ? `；首付 ${r.estimate.pays.map(([s, a]) => `${s}${a}`).join("、")}` : ""}。同旨同种子，结果不会因重下而变。`,
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof ModelUnavailableError) {
        return {
          ...done({ source: "manual", route: "act", argv: null, degraded: `钦天监推演未成：可手填。` }),
          fields: { ...BLANK_FIELDS, note: edict },
        };
      }
      return done({
        source: "model",
        route: "open",
        argv: null,
        rejectReason: msg,
        estimate: { dc: null, note: fastErr ? `五类未成：${fastErr}` : "" },
      });
    }
  }

  return done({
    source: "model",
    route: "reject",
    argv: null,
    rejectReason: fastErr ?? "旨意未能解析（开放旨意也关着）",
  });
}

export interface SubmitEdictInput {
  argv: string[];
  note?: string;
  expectedSaveVersion?: number | null;
  tx?: Tx;
  idempotencyKey?: string | null;
}

/**
 * 提交下旨（三阶段执行：锁外解析 → 锁内单事务完成结算、确定性模板旬报、appendEventLogTx、台账并返回 receipt 与 ledgerVersion → 锁外模型润色旬报）。
 *
 * `action`/`argv` 给了就**直接用**，不再调模型（工单 §1.3）。
 */
export async function submitEdict(
  userId: string,
  saveId: string,
  input: SubmitEdictInput,
): Promise<SubmitResult> {
  const started = Date.now();
  const argv = [...input.argv];
  // 原旨仍记入 note（编辑过也要记，否则起居注看不出皇上原话）
  if (input.note && !argv.includes("--note")) argv.push("--note", input.note);

  // kind 要按真实命令记：`roster`（人事）与 `zh`（总会议资）都不是旨意，
  // 一律记成 `act` 会让 save.last_kind 偏掉——`sim.py:cmd_undo` 用它判
  // 「最近一步是不是空旬」。RunOptions 的 kind 只有那六个值，故归入 admin。
  const head = argv[0] ?? "";
  const kind: EngineKind = head === "open" ? "open" : head === "tick" ? "tick" : head === "act" ? "act" : "admin";

  const runOpts = {
    saveId,
    userId,
    argv,
    kind,
    expectedVersion: input.expectedSaveVersion ?? undefined,
    idempotencyKey: input.idempotencyKey,
  };

  const executeInTx = async (tx: Tx) => {
    const out = await runInSave(runOpts, tx);
    const logLine = out.logLine !== undefined
      ? out.logLine
      : lastLogLine((await loadFiles(tx, saveId, ["log.md"]))["log.md"]);

    // 只在真的推进了才写旬报（报错路径引擎不写档）
    if (out.code !== 0 && out.code !== 5) {
      return {
        code: out.code,
        res: null,
        report: firstLine(out.stderr || out.stdout),
        reportSrc: "none" as const,
        logLine,
        version: out.version,
        persisted: out.persisted,
        ms: Date.now() - started,
        dirtyOnError: out.dirtyOnError ?? false,
        ledgerVersion: out.ledgerVersion,
        receipt: out.receipt ?? null,
      };
    }

    const res = parseSettlement(out.stdout);
    const templateReportText = buildTemplateReport(res, input.note ?? "");

    // 阶段二：单事务原子写入起居注事实索引（落确定性模板旬报）
    const eventLogSeq = await appendEventLogTx(tx, {
      saveId,
      line: logLine,
      res,
      kind: kindOfArgv(argv),
      edictText: input.note,
      report: templateReportText,
      reportSrc: "template",
    });

    if (eventLogSeq != null) {
      await updateActionRecord(tx, saveId, out.version, {
        eventLogSeq,
        eventLogSeqs: [eventLogSeq],
        artifactId: out.artifactId ?? undefined,
      });
    }

    return {
      code: out.code,
      res,
      report: templateReportText,
      reportSrc: "template" as const,
      logLine,
      version: out.version,
      persisted: out.persisted,
      ms: Date.now() - started,
      dirtyOnError: out.dirtyOnError ?? false,
      ledgerVersion: out.ledgerVersion,
      receipt: out.receipt ?? null,
      eventLogSeq,
    };
  };

  if (input.tx) {
    return executeInTx(input.tx);
  }

  const db = getDb();
  return db.transaction(executeInTx);
}

function lastLogLine(log: Buffer | undefined): string | null {
  const text = log?.toString("utf8");
  if (!text) return null;
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  return lines.at(-1) ?? null;
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

export function parseSettlement(stdout: string): Record<string, any> | null {
  const text = stdout.trim();
  if (!text.startsWith("{")) return null;
  try {
    return JSON.parse(text) as Record<string, any>;
  } catch {
    return null;
  }
}

export interface AppendEventLogInput {
  saveId: string;
  line: string | null;
  res: Record<string, any> | null;
  kind: string;
  /** 无结算 JSON 时（微调/启用）仍要记正确回合 */
  turn?: number;
  edictText?: string;
  actor?: string | null;
  report?: string;
  reportSrc?: string;
}

/**
 * 同一事务版：调用方已经持有存档行锁/事务（F03 的组织 apply、T04 下旨三阶段事务）。
 *
 * 与 `appendEventLog` 的区别是**不吞异常**：日志索引写失败要连同结算一起回滚，
 * 不能出现「档已推进、起居注索引却少一行」。
 * 成功插入后返回本次落盘的起居注序号 seq。
 */
export async function appendEventLogTx(tx: Tx, input: AppendEventLogInput): Promise<number | undefined> {
  if (!input.line) return undefined;
  const [owner] = await tx.select({ id: save.id }).from(save).where(eq(save.id, input.saveId)).for("update");
  if (!owner) throw new Error("存档不存在，无法写入起居注");
  const [inserted] = await tx
    .insert(eventLog)
    .values({
      saveId: input.saveId,
      seq: sql<number>`coalesce((select max(${eventLog.seq}) from ${eventLog} where ${eventLog.saveId} = ${input.saveId}), 0) + 1`,
      turn: Number(input.turn ?? input.res?.["回合"] ?? 0),
      kind: input.kind,
      line: input.line,
      res: input.res ?? null,
      edictText: input.edictText ?? null,
      actor: input.actor ?? (input.res?.["主办"] as string | undefined) ?? null,
      report: input.report ?? null,
      reportSrc: input.reportSrc ?? null,
    })
    .returning();
  return inserted?.seq;
}

/**
 * 追加一条起居注索引（`event_log`）。
 *
 * 权威仍是 `log.md` 原文；这张表只给它**加索引**：类别、完整结算 JSON、旬报、
 * 皇上原话。起居注页面的筛选、展开看结算、导出都靠它，而正文永远取 log.md。
 * 写失败不影响已提交的结算（同 `recordUsage` 的纪律）。
 */
export async function appendEventLog(input: AppendEventLogInput): Promise<void> {
  if (!input.line) return;
  try {
    const db = getDb();
    // 与同档结算使用同一把存档行锁。max(seq)+1 与插入在一个事务内，
    // 同档写入必须先排队，避免靠有限次数的唯一冲突重试仍然丢掉旬报。
    await db.transaction((tx) => appendEventLogTx(tx, input));
  } catch (err) {
    console.error("[event_log] 写入失败：", redactLog(err, ambientSecrets()));
  }
}

/** 从 argv 猜一次结算的类别（起居注筛选用）。 */
export function kindOfArgv(argv: string[]): string {
  const head = argv[0] ?? "";
  if (head === "act") {
    const i = argv.indexOf("--type");
    const typ = i >= 0 ? argv[i + 1] : "";
    if (typ === "赏赐" || typ === "募乡兵") return "旨意";
    return "旨意";
  }
  if (head === "roster") return "人事";
  if (head === "zh") return "人事";
  if (head === "tick") return "空旬";
  if (head === "policy" || head === "balance" || head === "abm" || head === "open") return "参数";
  return "旨意";
}

/**
 * 确定性模板旬报生成器（不调模型，锁内与降级时使用）。
 */
export function buildTemplateReport(
  res: Record<string, any> | null,
  edict: string,
): string {
  if (!res) return "";
  const parsed = parseJsonWithRaw(JSON.stringify(res));
  const dg = digest(parsed.value, parsed.raw);
  if (res["只记账"]) {
    return templateTemplateForBookkeeping(res, dg, edict);
  }
  return templateReport(dg, edict);
}

/**
 * 旬报：digest → `report` → 数字校验 → 不合格重写一次 → 仍不合格用模板旬报。
 *
 * **这一步失败绝不影响已提交的结算**（SPEC §5.10 末条）。
 */
export async function makeReport(
  userId: string,
  saveId: string,
  res: Record<string, any> | null,
  edict: string,
  engineCode: number,
): Promise<{ report: string; src: "model" | "template" | "none"; rejected?: string }> {
  if (!res) return { report: "", src: "none" };

  // 解析结算时保留原始数字字面量：模板旬报要跟 Python 一样写出 400.0 / 2 的区别
  const parsed = parseJsonWithRaw(JSON.stringify(res));
  const dg = digest(parsed.value, parsed.raw);

  // 只记账的赏赐：不推进旬，不写旬报（也不调模型）
  if (res["只记账"]) {
    return { report: templateTemplateForBookkeeping(res, dg, edict), src: "template" };
  }

  const source = JSON.stringify(res) + JSON.stringify(dg) + edict;

  if (await hasRoute("report").catch(() => false)) {
    let hint = "";
    let rejected = "";
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const out = await runTask({
          taskKey: "report",
          system: REPORT_SYS,
          user: reportPrompt(dg, edict) + hint,
          saveId,
          userId,
        });
        const text = out.text
          .trim()
          .replace(/^`+|`+$/g, "")
          .split("\n")
          .filter((l) => l.trim())
          .join("\n");
        const lines = text.split("\n");
        const bad = badNumbers(text, source);
        const mis = misplaced(text, res, dg);
        const pn =
          res["状态"] === "待票拟" &&
          !["骰", "待圣裁"].every((h) =>
            lines.filter((l) => l.startsWith(h)).every((l) => l.includes("待内阁票拟、司礼监批红，呈皇上裁定")),
          );
        if (lines.length <= 8 && bad.length === 0 && mis.length === 0 && !pn) {
          return { report: text, src: "model" };
        }
        rejected = [
          bad.length ? `结算里没有的数字 ${bad.join("/")}` : "",
          mis.length ? `数字挂错对象 ${mis.join("/")}` : "",
          lines.length > 8 ? `超过 8 行（${lines.length}）` : "",
          pn ? "骰行与待圣裁行须照录「待内阁票拟、司礼监批红，呈皇上裁定」" : "",
        ]
          .filter(Boolean)
          .join("；");
        hint = `\n上一稿不合格：${rejected}。照要点原样改正。`;
      } catch (err) {
        // 模型不可用：直接走模板，别让玩家看到报错
        rejected = err instanceof Error ? err.message : String(err);
        break;
      }
    }
    return { report: templateReport(dg, edict), src: "template", rejected };
  }

  return { report: templateReport(dg, edict), src: "template" };
}

/** 赏赐只记账的短报（照 `play._report` 的那段，不调模型）。 */
function templateTemplateForBookkeeping(
  res: Record<string, any>,
  dg: ReturnType<typeof digest>,
  edict: string,
): string {
  const ch = (res["变化"] ?? {}) as Record<string, string>;
  const zh = ["内帑", "太仓", "党争", "民心"]
    .filter((k) => k in ch)
    .map((k) => `${k} ${ch[k]}`);
  const yi = ((res["注"] ?? []) as string[]).filter((n) => /厚赏|频赏|靡费|内廷/.test(n));
  let text =
    `【${res["旬"]}·赏赐（只记账，不推进旬）】\n旨：${edict || dg.旨}（${dg.主办}经办）\n` +
    `果：${dg.果.join("；") || "无"}。\n账：${zh.join("；") || "—"}。`;
  if (yi.length) text += `\n议：${yi.join("；")}。`;
  return text;
}

/** 退出码 → 界面话术（§2.19）。 */
export function codeMessage(code: number): string {
  switch (code) {
    case 0:
      return "已成";
    case 2:
      return "此类旨意暂不支持";
    case 3:
      return "此旨未能施行（未推进、未写档）";
    case 4:
      return "钦天监推演未成，请稍后再下";
    case 5:
      return "世外之事：待内阁票拟、司礼监批红";
    default:
      return "出错了（未推进）";
  }
}
