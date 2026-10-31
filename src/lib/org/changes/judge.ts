import { spawn } from "node:child_process";
import path from "node:path";

import { engineTransport } from "@/engine-client/client";
import { engineChildEnv } from "@/engine-client/child-env";
import { resolveArtifactExecution } from "@/lib/versioning/manifest";
import type { Verdict } from "./apply";

/**
 * 调 Python 的职权判定（`api/org/authority_change.py` 的 `op()`）。
 *
 * 为什么不自己算：骰子、修正、掣肘、DC 构成全在引擎里（`roll`/`actor_mods`/`wei_check`）。
 * 在 TS 重写一遍必然分叉——这是项目里反复吃亏的那类事（文本层缓存键、库指纹）。
 *
 * 两条传输，与 `engine-client` 同口径：
 * - `http`：POST 到 `xchao-engine` 的 `/api/engine`，payload 带 `org_op`，由引擎宿主
 *   在进程内分派给 `api/org/authority_change.py` 的 `op()`（不再单独部署该文件为函数）；
 * - 本地：直接起 Python 子进程（开发）。
 */
export interface JudgeApplyResult {
  verdict: Verdict;
  /** Python 已经应用过后果（党争/好感/民心）的新 world —— TS 直接落库 */
  world: Record<string, unknown>;
  outcome: { 结果: string; 生效: boolean; 效果: string[]; notes: string[] };
}

/**
 * 判定**并应用后果**，返回新 world。
 *
 * 为什么让 Python 一次做完：`eff()` 处理 clamp、prov 遍历、取整。
 * 在 TS 重写一遍必然分叉（本项目在缓存键、指纹、额度上都栽过同样的事）。
 */
export async function judgeAndApply(
  world: Record<string, unknown>,
  field: string,
  actor: string,
  seed?: string | null,
): Promise<JudgeApplyResult> {
  const payload = { org_op: "judge_and_apply", world, field, actor, seed: seed ?? undefined };
  return callEngine(payload);
}

/** 只判定、不应用（核对阶段用）。 */
export async function judgeAuthorityChange(
  world: Record<string, unknown>,
  field: string,
  actor: string,
  seed?: string | null,
): Promise<Verdict> {
  const payload = { org_op: "judge", world, field, actor, seed: seed ?? undefined };
  const r = await callEngine<{ verdict: Verdict }>(payload);
  return r.verdict;
}

/**
 * 任免判定（去职/新任）并应用后果，返回新 world。
 *
 * 为什么也交给 Python：四档效果里「任：忠+8、其派+3」「免：忠−20、其派−5」
 * 与封驳的「党争+5、主办好−3、对方派+2」都是 `do_renmian` 的既有口径。
 * 在 TS 重写一遍，改一个数就是两个真相。
 *
 * 返回的 world 已**删掉** `posts` 里目标人的条目——启用扩展后组织权威在
 * `org_ext`，`do_renmian` 顺手写的那个键会变成第二写源。
 */
export async function judgeAndApplyRenmian(
  world: Record<string, unknown>,
  target: string,
  mode: "任" | "免",
  actor: string,
  seed?: string | null,
): Promise<JudgeApplyResult> {
  const payload = { org_op: "judge_renmian", world, target, mode, actor, seed: seed ?? undefined };
  return callEngine(payload);
}

async function callEngine<T>(payload: Record<string, unknown>): Promise<T> {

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
      signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok) throw new Error(`判定函数返回 ${res.status}：${(await res.text().catch(() => "")).slice(0, 200)}`);
    const body = (await res.json()) as { code: number; stderr?: string } & Record<string, unknown>;
    if (body.code !== 0) {
      throw new Error(`判定失败（code=${body.code}）：${body.stderr ?? ""}`);
    }
    return body as unknown as T;
  }

  // 本地：起子进程，喂 JSON 到 stdin
  const appDir = process.cwd();
  const artifactId = payload.artifactId as string | undefined;
  const { artifact, artifactDir } = resolveArtifactExecution(artifactId, appDir);
  if (payload.pythonTreeDigest && payload.pythonTreeDigest !== artifact.pythonTreeDigest) {
    throw new Error(`pythonTreeDigest 不匹配：期望 ${payload.pythonTreeDigest}，制品清单为 ${artifact.pythonTreeDigest}`);
  }

  const script = path.join(artifactDir, "api", "org", "authority_change.py");
  const code = [
    "import sys, json, os",
    `sys.path.insert(0, ${JSON.stringify(path.join(artifactDir, "api", "org"))})`,
    `sys.path.insert(0, ${JSON.stringify(artifactDir)})`,
    "import authority_change as m",
    "print(json.dumps(m.op(json.loads(sys.stdin.read())), ensure_ascii=False))",
  ].join("\n");

  // 白名单环境（复验 B5 第 3 条）：删键式的黑名单删不完，改成只放运行必需项
  const env = engineChildEnv();
  const pythonPathParts = [artifactDir, path.join(artifactDir, "api", "org")];
  if (env.PYTHONPATH) {
    pythonPathParts.push(...env.PYTHONPATH.split(path.delimiter).filter((p) => p !== appDir));
  }
  env.PYTHONPATH = pythonPathParts.join(path.delimiter);
  void script;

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

  const body = JSON.parse(out) as { code: number; stderr?: string } & Record<string, unknown>;
  if (body.code !== 0) {
    throw new Error(`判定失败（code=${body.code}）：${body.stderr ?? ""}`);
  }
  return body as unknown as T;
}
