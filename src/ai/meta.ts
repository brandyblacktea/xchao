import type { EngineMeta } from "@/prompts";

import { engineTransport } from "@/engine-client/client";
import { spawn } from "node:child_process";
import path from "node:path";

/**
 * 规则元数据（`ACT_ARGS` / `EDICTS` / `PROVS` / 名册 / 政令表）从引擎取一次，进程内缓存。
 *
 * 为什么不在 TS 里抄一份：这些是**规则数据**，随引擎迭代。抄了就有两个源，
 * 提示词里「哪些类别可用哪些参数」会慢慢与引擎对不上。
 * `tools/golden/text_diff.py` 对这两份做了逐项断言，抄歪了立刻报。
 *
 * 缓存：元数据在同一个部署里是常量（引擎源码不变），首次取到就一直用。
 * 取不到时抛错——调用方据此降级（解析走本地正则 + 手填）。
 */

let cached: { meta: EngineMeta; at: number } | null = null;
const TTL_MS = 10 * 60 * 1000; // 保守：十分钟后重取，免得热更新时一直用旧规则

interface RawMeta {
  actArgs: { name: string; flag: string; help?: string; used: string[] }[];
  edicts: { name: string; doc: string }[];
  types: string[];
  provs: string[];
  /** 名册：姓名 → 职务（`meta.roster` 的契约，`text_diff.py` 有断言盯着） */
  roster: Record<string, string>;
  /** 默认名册派系，独立字段保持旧提示词名册契约。 */
  rosterFacs?: Record<string, string>;
  /**
   * 缺名册旧档启用组织扩展时用的默认名册 = **当前世界实际生效的旧语义**
   * （`sim.roster_map(w)` 缺字段时返回的 `sim.ROSTER`），只补所属/分管。
   * 不含 `ROSTER_FIX` 那次「首事物化更正」（那是 `roster init` 的显式动作）。
   */
  rosterDefaults?: { name: string; post: string; fac: string; org: string; fen: string; since?: number; by?: string }[];
  /** 「更正后的新局剧本」（含 `ROSTER_FIX`）：技术启用**不采用**，仅作对照与显式迁移用。 */
  rosterCorrected?: { name: string; post: string; fac: string; org: string; fen: string; since?: number; by?: string }[];
  /** 流程参数表（`auto.CFG_SPEC`）。 */
  cfgSpec?: { name: string; default: unknown; min: number | null; max: number | null; doc: string; type?: "int" | "float" | "list" | "dict" | "str" | "bool" }[];
  /** 事件路由初值（`auto.ROUTE0`）。 */
  route0?: Record<string, Record<string, unknown>>;
  policies: { name: string; provs: string[]; rng: [number, number]; turns: number; doc: string }[];
}

/** 走 HTTP 函数取元数据。 */
async function viaHttp(): Promise<RawMeta> {
  const base = (process.env.ENGINE_BASE_URL ?? "").replace(/\/+$/, "");
  const token = process.env.ENGINE_TOKEN ?? "";
  const res = await fetch(`${base}/api/engine`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ meta_op: true }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`取引擎元数据失败：HTTP ${res.status}`);
  const body = (await res.json()) as { meta?: RawMeta; stderr?: string };
  if (!body.meta) throw new Error(`引擎没给元数据：${body.stderr ?? ""}`.slice(0, 300));
  return body.meta;
}

/** 本地直跑：起一次 Python 取元数据（开发时不必部署）。 */
async function viaLocal(): Promise<RawMeta> {
  const script = path.join(process.cwd(), "api", "engine", "index.py");
  const py = process.env.PYTHON_BIN ?? "python3";
  const code = [
    "import sys, json, os",
    `sys.path.insert(0, os.path.dirname(${JSON.stringify(script)}))`,
    "import importlib.util",
    `spec = importlib.util.spec_from_file_location('eng', ${JSON.stringify(script)})`,
    "m = importlib.util.module_from_spec(spec); sys.modules['eng'] = m",
    "spec.loader.exec_module(m)",
    "print(json.dumps(m.run({'meta_op': True})['meta'], ensure_ascii=False))",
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
    child.on("error", reject);
    child.on("close", (c) => (c === 0 ? resolve(stdout) : reject(new Error(stderr.slice(0, 300)))));
  });
  return JSON.parse(out) as RawMeta;
}

/** 取元数据（带缓存）。 */
export async function fetchEngineMeta(force = false): Promise<EngineMeta> {
  if (!force && cached && Date.now() - cached.at < TTL_MS) return cached.meta;

  const raw = engineTransport() === "http" ? await viaHttp() : await viaLocal();
  const meta: EngineMeta = {
    actArgs: raw.actArgs,
    edicts: raw.edicts,
    types: raw.types,
    provs: raw.provs,
    roster: raw.roster,
    rosterFacs: raw.rosterFacs,
    rosterDefaults: raw.rosterDefaults,
    rosterCorrected: raw.rosterCorrected,
    cfgSpec: raw.cfgSpec,
    route0: raw.route0,
    hasXiang: false, // 存档相关，由调用方按档覆盖
    abm: false,
    policies: raw.policies,
  };
  cached = { meta, at: Date.now() };
  return meta;
}

/** 测试与脚本用：清缓存。 */
export function clearEngineMetaCache(): void {
  cached = null;
}
