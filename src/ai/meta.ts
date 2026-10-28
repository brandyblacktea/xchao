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
  /**
   * 名册。老版本引擎回 `{姓名: 职务}`；新版回 `{姓名: {post, fac}}`
   * （P1a 要派系来做旧档组织视图）。两种都认，见 `normaliseRoster`。
   */
  roster: Record<string, string | { post: string; fac?: string }>;
  /** 新版引擎另给的纯职务表（兼容字段） */
  rosterPosts?: Record<string, string>;
  policies: { name: string; provs: string[]; rng: [number, number]; turns: number; doc: string }[];
}

/**
 * 名册归一：统一成 `{姓名: 职务}` 供 `EngineMeta.roster` 用，
 * 派系另存一份，供旧档组织视图兜底。
 */
function normaliseRoster(raw: RawMeta): {
  posts: Record<string, string>;
  facs: Record<string, string>;
} {
  const posts: Record<string, string> = {};
  const facs: Record<string, string> = {};
  for (const [name, v] of Object.entries(raw.roster ?? {})) {
    if (typeof v === "string") {
      posts[name] = v;
    } else if (v && typeof v === "object") {
      posts[name] = v.post;
      if (v.fac) facs[name] = v.fac;
    }
  }
  // 老引擎若只给 rosterPosts，以它为准补齐
  for (const [name, post] of Object.entries(raw.rosterPosts ?? {})) {
    if (!(name in posts)) posts[name] = post;
  }
  return { posts, facs };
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
    roster: normaliseRoster(raw).posts,
    rosterFacs: normaliseRoster(raw).facs,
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
