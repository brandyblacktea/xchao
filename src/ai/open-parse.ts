import { getDb } from "@/db";
import { openCache } from "@/db/schema";
import { engineTransport } from "@/engine-client/client";
import { parseJsonWithRaw } from "@/text/jsonraw";
import { ModelUnavailableError } from "@/ai/openai-compatible";
import { runTask } from "@/ai/runTask";
import { ambientSecrets, redactLog } from "@/lib/redact";

import { and, eq } from "drizzle-orm";
import { spawn } from "node:child_process";
import path from "node:path";

/**
 * 开放旨意（SPEC §2.12、§4.3「五类不行就走 open 并 price 预估」）。
 *
 * 分工照 `openedict.py` 与 `play.py` 的原样：**规则全在 Python，TS 只调模型与编排**。
 *
 * - 提示词、`validate`（含价目表与守恒）、`cards`、`price`、**缓存键**都走
 *   `api/engine/index.py` 的 `open_op`。缓存键非走 Python 不可：它用
 *   `opennorm.normalize_edict` 而不是 `play.normalize`，TS 自己算会算出另一个键，
 *   同一句话落进两个缓存槽，重下就重复扣钱。
 * - 拆分本身是模型活（`open_parse` taskKey），失败**重拆一次**并把 `hint`
 *   带回去（同 `play.open_parse` 的 hint 机制）。
 * - 缓存落在存档目录的 `open_cache.json`（与引擎同格式），随整目录快照一起走。
 */

/** 与 `openedict.OpenError` 对应的拒办（退出码 3）。 */
export class OpenError extends Error {
  readonly fatal: boolean;
  constructor(message: string, fatal: boolean) {
    super(message);
    this.name = "OpenError";
    this.fatal = fatal;
  }
}

export interface OpenEstimate {
  cost: number;
  benefit: number;
  factor: number;
  verdict: string;
  dc: number;
  dc_parts: Record<string, number>;
  pays: [string, number][];
  hurt: string[];
  repeat: number;
}

export interface OpenPlan {
  title: string;
  actor: string;
  ops: Record<string, unknown>[];
}

/** 引擎侧的纯计算调用（本地子进程或线上函数）。 */
async function engineOpen(payload: Record<string, unknown>): Promise<Record<string, any>> {
  if (engineTransport() === "http") {
    const base = (process.env.ENGINE_BASE_URL ?? "").replace(/\/+$/, "");
    const token = process.env.ENGINE_TOKEN ?? "";
    const res = await fetch(`${base}/api/engine`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`引擎返回 ${res.status}`);
    return (await res.json()) as Record<string, any>;
  }

  // 本地：起一次 Python 算（与 meta.ts 同一手法）
  const script = path.join(process.cwd(), "api", "engine", "index.py");
  const py = process.env.PYTHON_BIN ?? "python3";
  const code = [
    "import sys, json, os, importlib.util",
    `sys.path.insert(0, os.path.dirname(${JSON.stringify(script)}))`,
    `spec = importlib.util.spec_from_file_location('eng', ${JSON.stringify(script)})`,
    "m = importlib.util.module_from_spec(spec); sys.modules['eng'] = m",
    "spec.loader.exec_module(m)",
    "print(json.dumps(m.run(json.loads(sys.stdin.read())), ensure_ascii=False))",
  ].join("\n");
  const env: NodeJS.ProcessEnv = { ...process.env, PYTHONHASHSEED: "0", PYTHONIOENCODING: "utf-8" };
  for (const k of ["DATABASE_URL", "DATABASE_URL_UNPOOLED", "APP_SECRET", "APP_PASSWORD", "ENGINE_TOKEN", "CRON_SECRET"]) {
    delete env[k];
  }
  const out = await new Promise<string>((resolve, reject) => {
    const child = spawn(py, ["-c", code], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
    child.on("error", reject);
    child.on("close", (c) => (c === 0 ? resolve(stdout) : reject(new Error(stderr.slice(0, 400) || `rc=${c}`))));
  });
  return JSON.parse(out) as Record<string, any>;
}

/** 缓存键（Python 算，保证与引擎一致）。 */
export async function openCacheKey(edict: string): Promise<{ key: string; norm: string }> {
  const r = await engineOpen({ open_op: "cache_key", edict });
  if (r["code"] !== 0) throw new Error(r["stderr"] || "算缓存键失败");
  return { key: r["key"] as string, norm: r["norm"] as string };
}

/** 取缓存里的 plan；没有就 null。 */
export async function getCachedPlan(saveId: string, edict: string): Promise<OpenPlan | null> {
  const { key } = await openCacheKey(edict);
  const db = getDb();
  const [row] = await db
    .select()
    .from(openCache)
    .where(and(eq(openCache.saveId, saveId), eq(openCache.key, key)))
    .limit(1);
  const plan = (row?.plan as OpenPlan | undefined) ?? null;
  return plan && Array.isArray(plan.ops) ? plan : null;
}

/** 写缓存。失败不影响主流程（缓存是加速器，不是真相）。 */
export async function putCachedPlan(saveId: string, edict: string, plan: OpenPlan): Promise<void> {
  try {
    const { key } = await openCacheKey(edict);
    const db = getDb();
    await db
      .insert(openCache)
      .values({ saveId, key, plan: plan as never })
      .onConflictDoUpdate({ target: [openCache.saveId, openCache.key], set: { plan: plan as never } });
  } catch (err) {
    console.error("[open_cache] 写入失败：", redactLog(err, ambientSecrets()));
  }
}

/** 校验 + 定价。`OpenError` 带 fatal（规矩性拒办，不再重拆）。 */
export async function checkPlan(
  edict: string,
  plan: unknown,
  world: Record<string, unknown>,
): Promise<OpenEstimate> {
  const r = await engineOpen({ open_op: "check", edict, plan, world });
  if (r["code"] === 3 && r["ok"] === false) {
    throw new OpenError(String(r["error"] ?? "此旨不可施行"), Boolean(r["fatal"]));
  }
  if (r["code"] !== 0) throw new Error(String(r["stderr"] || "校验失败"));
  return r["estimate"] as OpenEstimate;
}

/** 生成开放旨意提示词（含 hint），由 Python 出。 */
export async function openPrompt(
  edict: string,
  world: Record<string, unknown>,
  hint = "",
): Promise<{ sys: string; prompt: string }> {
  const r = await engineOpen({ open_op: "prompt", edict, world, hint });
  if (r["code"] !== 0) throw new Error(String(r["stderr"] || "生成开放提示词失败"));
  return { sys: r["sys"] as string, prompt: r["prompt"] as string };
}

/** 世外之事的判词（照 `openedict.WORLDLY`）。命中且模型拒时改走礼仪兜底。 */
const WORLDLY = [
  "点石成金", "长生", "不死", "成仙", "呼风唤雨", "撒豆成兵", "死而复生",
  "起死回生", "移山", "炼丹求仙", "天降",
];

/** 从模型回复里取 plan（模型常包一层说明文字）。 */
function extractPlan(text: string): OpenPlan {
  const m = /\{[\s\S]*\}/.exec(text);
  if (!m) throw new Error("模型未给出 JSON");
  const j = JSON.parse(m[0]) as OpenPlan;
  if (!Array.isArray(j.ops)) throw new Error("模型所给 JSON 缺少 ops");
  return j;
}

export interface OpenResult {
  plan: OpenPlan;
  estimate: OpenEstimate;
  /** 重拆次数（0 = 一次成） */
  retries: number;
  /** 是否来自缓存 */
  cached: boolean;
}

/**
 * 拆解开放旨意：缓存 → 模型 → 校验，失败带 hint 重拆一次。
 *
 * 与 `play.open_parse` 对齐的几处：
 * - 世外之事**不替皇上判**：模型若 reject，按小档礼仪事项 + 剧情记，挂待票拟。
 * - 规矩性拒办（白得之利、事项至多、已在办）不再重拆——再问一遍只会得到同样的错。
 */
export async function parseOpen(
  opts: {
    saveId: string;
    userId: string;
    edict: string;
    world: Record<string, unknown>;
  },
): Promise<OpenResult> {
  const cached = await getCachedPlan(opts.saveId, opts.edict);
  if (cached) {
    const estimate = await checkPlan(opts.edict, cached, opts.world);
    return { plan: cached, estimate, retries: 0, cached: true };
  }

  let hint = "";
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { sys, prompt } = await openPrompt(opts.edict, opts.world, hint);

    let plan: OpenPlan;
    try {
      const out = await runTask({
        taskKey: "open_parse",
        system: sys,
        user: prompt,
        json: true,
        saveId: opts.saveId,
        userId: opts.userId,
      });
      plan = extractPlan(out.text);
    } catch (err) {
      if (err instanceof ModelUnavailableError) throw err; // 模型不可用：调用方降级，别当解析错
      hint = err instanceof Error ? err.message : String(err);
      lastError = hint;
      continue;
    }

    // 世外兜底：模型拒了也不替皇上判（同 play.open_parse）
    const ops = plan.ops;
    const worldly = WORLDLY.some((x) => opts.edict.includes(x));
    const rejected = ops.some((o) => o["op"] === "reject");
    if (worldly && rejected) {
      const title = opts.edict.replace(/[，。！!、\s]/g, "").slice(0, 8);
      const actor =
        (opts.world["roster"] as { name: string; post: string }[] | undefined)?.find((r) => r.post === "礼部")?.name ??
        Object.keys((opts.world["roster"] as Record<string, string>) ?? {})[0] ??
        "柳如烟";
      plan = {
        title,
        actor,
        ops: [
          { op: "project", name: title, kind: "礼仪", tier: "小" },
          { op: "story" },
        ],
      };
    } else if (rejected) {
      const why = (ops.find((o) => o["op"] === "reject")?.["why"] as string) ?? "此旨不可施行";
      throw new OpenError(why, true);
    }

    try {
      const estimate = await checkPlan(opts.edict, plan, opts.world);
      await putCachedPlan(opts.saveId, opts.edict, plan);
      return { plan, estimate, retries: attempt, cached: false };
    } catch (err) {
      if (err instanceof OpenError && err.fatal) throw err; // 规矩性拒办：不重拆
      hint = err instanceof Error ? err.message : String(err);
      lastError = hint;
    }
  }
  throw new OpenError(`开放旨意拆解不合规：${lastError}`, false);
}
