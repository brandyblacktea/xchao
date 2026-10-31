/**
 * 正式动作的目录级结算（F03）。
 *
 * 判定的数值后果、推进一旬、随机/必发事件、起居注、备份都必须由**引擎自己**做，
 * 否则就会出现第二套结算（与 `runInSave` 分叉）。所以这里把整份目录通过
 * `/api/engine` 的 `org_op` 交给 `api/org/authority_change.py` 的
 * `settle`/`commit_no_advance`（该文件不再单独部署为函数，由 engine 宿主进程内分派）：
 *
 * - `settle`：在临时目录里用 `Store` 跑一次真实 `cmd_act`，返回整目录（含新 backup）；
 * - `commit_no_advance`：备份 → 写新 world → 追加起居注，但 turn 不变。
 *
 * TS 只负责把返回目录合回当前事务，不另写一套账。
 */

import { spawn } from "node:child_process";
import path from "node:path";

import type { EngineFiles } from "@/engine-client/client";
import { engineTransport } from "@/engine-client/client";
import { engineChildEnv } from "@/engine-client/child-env";
import { resolveArtifactExecution } from "@/lib/versioning/manifest";

export interface SettlementResult {
  code: number;
  stderr: string;
  world?: Record<string, any>;
  res?: Record<string, any> | null;
  files?: EngineFiles | null;
  logLine?: string | null;
}

async function call(payload: Record<string, unknown>): Promise<SettlementResult> {
  if (engineTransport() === "http") {
    const base = (process.env.ENGINE_BASE_URL ?? "").replace(/\/+$/, "");
    const token = process.env.ENGINE_TOKEN ?? "";
    const res = await fetch(`${base}/api/engine`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`结算函数返回 ${res.status}：${(await res.text().catch(() => "")).slice(0, 200)}`);
    return (await res.json()) as SettlementResult;
  }

  const appDir = process.cwd();
  const artifactId = payload.artifactId as string | undefined;
  const { artifact, artifactDir } = resolveArtifactExecution(artifactId, appDir);
  if (payload.pythonTreeDigest && payload.pythonTreeDigest !== artifact.pythonTreeDigest) {
    throw new Error(`pythonTreeDigest 不匹配：期望 ${payload.pythonTreeDigest}，制品清单为 ${artifact.pythonTreeDigest}`);
  }

  const code = [
    "import sys, json",
    `sys.path.insert(0, ${JSON.stringify(path.join(artifactDir, "api", "org"))})`,
    `sys.path.insert(0, ${JSON.stringify(artifactDir)})`,
    "import authority_change as m",
    "print(json.dumps(m.op(json.loads(sys.stdin.read())), ensure_ascii=False))",
  ].join("\n");
  // 白名单环境（复验 B5 第 3 条）：只放运行必需项
  const env = engineChildEnv();
  const pythonPathParts = [artifactDir, path.join(artifactDir, "api", "org")];
  if (env.PYTHONPATH) {
    pythonPathParts.push(...env.PYTHONPATH.split(path.delimiter).filter((p) => p !== appDir));
  }
  env.PYTHONPATH = pythonPathParts.join(path.delimiter);

  const out = await new Promise<string>((resolve, reject) => {
    const child = spawn(process.env.PYTHON_BIN ?? "python3", ["-c", code], { env, cwd: artifactDir });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (c) => (c === 0 ? resolve(stdout) : reject(new Error(stderr.slice(0, 400)))));
    child.stdin.end(JSON.stringify(payload));
  });
  return JSON.parse(out) as SettlementResult;
}

export interface SettleFormalInput {
  files: EngineFiles;
  kind: "renmian" | "authority";
  seed: string;
  actor: string;
  target?: string;
  mode?: "任" | "免";
  field?: string;
  value?: unknown;
  level?: string | null;
  note?: string;
  /**
   * 同批的**微调项**（不掷骰的那些）。
   *
   * 为什么必须交给结算一起去写（审阅 R3）：一个批次允许「一个判定项 + 若干微调」，
   * 而判定只有一次。若微调留到 TS 侧在结算**之后**写，就会写到另一份 world 上
   * （结算返回的是新 world），或者干脆漏掉——接口返回 applied=true，参数却没变。
   *
   * 所以微调跟着结算走：成行才写、封驳一个都不写。顺序由
   * `orderAuthorityOps` 决定（先建路由 lead，再改其 co/lvl/up）。
   */
  tweaks?: { field: string; value: unknown }[];
  artifactId?: string;
  pythonTreeDigest?: string | null;
}

/** 正式动作：真实 `cmd_act`（成行或封驳都推进一旬）。 */
export async function settleFormal(input: SettleFormalInput): Promise<SettlementResult> {
  return call({ org_op: "settle", ...input });
}

/** 微调/技术启用：备份 + 写 world + 日志，不推进。 */
export async function commitNoAdvance(input: {
  files: EngineFiles;
  world: Record<string, any>;
  logLine: string;
  artifactId?: string;
  pythonTreeDigest?: string | null;
}): Promise<SettlementResult> {
  return call({ org_op: "commit_no_advance", ...input });
}
