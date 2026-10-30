import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

import { engineChildEnv } from "./child-env";
import { resolveArtifactExecution } from "@/lib/versioning/manifest";

/**
 * 引擎传输层：把「一份目录 + 一串 argv」交给 Python 引擎，拿回「一份目录 + stdout + 退出码」。
 *
 * 两种传输，行为一致：
 * - `http`：调 Vercel Python 函数（线上）。函数在**另一个 Vercel 项目**里——Next 的框架预设
 *   不会把根目录 `api/*.py` 打包成函数，`builds` 里混 `@vercel/next` 与 `@vercel/python`
 *   又只会留下 Next 那一个 lambda（两种顺序都试过）。所以引擎单独建项目 `xchao-engine`，
 *   同仓库、根目录、framework=Other，靠 `ENGINE_BASE_URL` 指过去。
 * - `local`：本地直接 `python3 sim.py` 子进程（没配 `ENGINE_BASE_URL` 时）。开发时不必部署。
 *
 * 两处细节都是为了「逐字节一致」：
 * - `PYTHONHASHSEED=0`：否则 set 遍历次序会随进程漂移，对拍会假失败。
 * - `TZ=Asia/Shanghai`：备份文件名、叫醒计数看本地时间，与线上一致。
 */

export type EngineFiles = Record<string, string>; // 相对路径 → base64

export interface EngineResult {
  /** 引擎退出码，原样返回：0/2/3/4/5，报错为 1，超时 124 */
  code: number;
  stdout: string;
  stderr: string;
  /** 跑完后的整目录；超时或参数非法时为 null（不落库） */
  files: EngineFiles | null;
  manifest: { path: string; size: number; sha256: string }[] | null;
  ms: number;
  timedOut?: boolean;
}

export interface EngineCall {
  argv: string[];
  files: EngineFiles;
  timeout?: number;
  artifactId?: string;
  pythonTreeDigest?: string;
}

const DEFAULT_TIMEOUT = 60;

function engineBaseUrl(): string {
  return (process.env.ENGINE_BASE_URL ?? "").replace(/\/+$/, "");
}

export function engineTransport(): "http" | "local" {
  return engineBaseUrl() ? "http" : "local";
}

export async function callEngine(call: EngineCall): Promise<EngineResult> {
  const base = engineBaseUrl();
  if (base) return callHttp(base, call);
  return callLocal(call);
}

async function callHttp(base: string, call: EngineCall): Promise<EngineResult> {
  const body = gzipSync(Buffer.from(JSON.stringify(call), "utf8"));
  const token = process.env.ENGINE_TOKEN ?? "";
  const res = await fetch(`${base}/api/engine`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-encoding": "gzip",
      "accept-encoding": "gzip",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body,
    // 引擎自己会超时（默认 60s），这里多给一点余量，避免客户端先断开
    signal: AbortSignal.timeout(((call.timeout ?? DEFAULT_TIMEOUT) + 15) * 1000),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`引擎函数返回 ${res.status}：${text.slice(0, 300)}`);
  }

  const raw = Buffer.from(await res.arrayBuffer());
  // 不认 `content-encoding` 头：undici 有时自己解了 gzip 却仍留着那个头，
  // 按魔数判断才不会在「已解压的正文」上再解一次。
  const decoded = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw;
  const json = JSON.parse(decoded.toString("utf8")) as EngineResult & { ok?: boolean };
  return {
    code: json.code,
    stdout: json.stdout ?? "",
    stderr: json.stderr ?? "",
    files: json.files ?? null,
    manifest: json.manifest ?? null,
    ms: json.ms ?? 0,
    timedOut: json.timedOut,
  };
}

/** 本地直跑：临时目录 + 子进程，做法与 `tools/z_common.py` 一致。 */
async function callLocal(call: EngineCall): Promise<EngineResult> {
  const appDir = process.cwd();
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xchao-"));
  const started = Date.now();
  try {
    for (const [rel, b64] of Object.entries(call.files)) {
      const dst = path.join(tmp, ...rel.split("/"));
      await fs.mkdir(path.dirname(dst), { recursive: true });
      await fs.writeFile(dst, Buffer.from(b64, "base64"));
    }

    const { artifact, artifactDir } = resolveArtifactExecution(call.artifactId, appDir);
    if (call.pythonTreeDigest && call.pythonTreeDigest !== artifact.pythonTreeDigest) {
      throw new Error(`pythonTreeDigest 不匹配：期望 ${call.pythonTreeDigest}，制品清单为 ${artifact.pythonTreeDigest}`);
    }

    const args = [path.join(artifactDir, "sim.py"), "--world", path.join(tmp, "world.json"), ...call.argv];
    // 白名单造环境（复验 B5 第 3 条）：原实现整体继承再删一个键，其余凭证照样进子进程。
    const env = engineChildEnv();
    // 确保目标制品目录置于 PYTHONPATH 首位
    const pythonPathParts = [artifactDir, path.join(artifactDir, "api", "org")];
    if (env.PYTHONPATH) {
      pythonPathParts.push(...env.PYTHONPATH.split(path.delimiter).filter((p) => p !== appDir));
    }
    env.PYTHONPATH = pythonPathParts.join(path.delimiter);

    const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.env.PYTHON_BIN ?? "python3", args, { cwd: tmp, env });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), (call.timeout ?? DEFAULT_TIMEOUT) * 1000);
      child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
      child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
      child.on("error", reject);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? 124, stdout, stderr });
      });
    });

    const files: EngineFiles = {};
    const manifest: EngineResult["manifest"] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.isFile()) {
          const buf = await fs.readFile(full);
          const rel = path.relative(tmp, full).split(path.sep).join("/");
          files[rel] = buf.toString("base64");
          manifest.push({ path: rel, size: buf.length, sha256: await sha256(buf) });
        }
      }
    };
    await walk(tmp);

    return { ...result, files, manifest, ms: Date.now() - started };
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

async function sha256(buf: Buffer): Promise<string> {
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(buf).digest("hex");
}
