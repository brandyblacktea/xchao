/**
 * 调 Python 的事件抽取（`api/org/dispatch.py`）。
 *
 * 为什么不自己在 TS 里解析引擎的结算结果：
 * `auto.extract`（`auto.py:176`）里的 `EV_NAME`、`NOTE_RX` 是一张**规则表**，
 * 把引擎的随机事件名映射到 `灾/虏/倭/党/贪/逆/丰`，还认在办事项的二十来条注文。
 * 抄一份到 TS 就是两个真相，引擎一改（或加一类事件）就对不上，
 * 而且是**静默**对不上——事件照投，只是类别错了。
 *
 * 传输与 `engine-client/client.ts` 同口径：`http` 打引擎项目，本地起子进程。
 */

import { spawn } from "node:child_process";
import path from "node:path";

import { engineTransport } from "@/engine-client/client";
import { engineChildEnv } from "@/engine-client/child-env";
import { resolveArtifactExecution } from "@/lib/versioning/manifest";
import type { EngineEvent, RouteConfig } from "@/lib/org/deliver";

export async function extractEvents(
  world: Record<string, unknown>,
  res: Record<string, unknown>,
): Promise<EngineEvent[]> {
  const r = await call<{ events: EngineEvent[] }>({ org_op: "extract", world, res });
  return r.events ?? [];
}

export async function routeOf(
  world: Record<string, unknown>,
  kind: string,
): Promise<RouteConfig | null> {
  const r = await call<{ route: RouteConfig | null }>({ org_op: "route_of", world, kind });
  return r.route ?? null;
}

async function call<T>(payload: Record<string, unknown>): Promise<T> {
  if (engineTransport() === "http") {
    const base = (process.env.ENGINE_BASE_URL ?? "").replace(/\/+$/, "");
    const token = process.env.ENGINE_TOKEN ?? "";
    const res = await fetch(`${base}/api/org/dispatch`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok) throw new Error(`事件抽取返回 ${res.status}：${(await res.text().catch(() => "")).slice(0, 200)}`);
    const body = (await res.json()) as { code: number; stderr?: string } & Record<string, unknown>;
    if (body.code !== 0) throw new Error(`事件抽取失败（code=${body.code}）：${body.stderr ?? ""}`);
    return body as unknown as T;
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
    "import dispatch as m",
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
  const body = JSON.parse(out) as { code: number; stderr?: string } & Record<string, unknown>;
  if (body.code !== 0) throw new Error(`事件抽取失败（code=${body.code}）：${body.stderr ?? ""}`);
  return body as unknown as T;
}
