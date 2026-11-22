import { spawn } from "node:child_process";
import http from "node:http";
import https from "node:https";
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

/**
 * 统一向引擎 `/api/engine` 发送 gzip 压缩 JSON 载荷（供 org_op / open_op 等共享）。
 *
 * `api/engine/index.py` 原生支持 `content-encoding: gzip` 请求体与 `accept-encoding: gzip` 响应体，
 * 避免携带整份 `world.json` 或目录时撞上 Vercel 4.5 MB 请求体上限。
 */
export async function postEngineJson<T = Record<string, unknown>>(
  payload: Record<string, unknown>,
  opts: { timeoutMs?: number; errorPrefix?: string } = {},
): Promise<T> {
  const base = engineBaseUrl();
  const token = process.env.ENGINE_TOKEN ?? "";
  const timeoutMs = opts.timeoutMs ?? 25_000;
  const errorPrefix = opts.errorPrefix ?? "引擎返回";
  const body = gzipSync(Buffer.from(JSON.stringify(payload), "utf8"));
  const res = await fetch(`${base}/api/engine`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-encoding": "gzip",
      "accept-encoding": "gzip",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: new Uint8Array(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`${errorPrefix} ${res.status}：${(await res.text().catch(() => "")).slice(0, 200)}`);
  }
  return (await res.json()) as T;
}

async function callHttp(base: string, call: EngineCall): Promise<EngineResult> {
  const body = gzipSync(Buffer.from(JSON.stringify(call), "utf8"));
  const token = process.env.ENGINE_TOKEN ?? "";
  const url = new URL(`${base}/api/engine`);
  if (url.username || url.password) throw new Error("引擎地址不得包含用户信息");
  const rawResponse = await requestRawResponse(url, body, token, ((call.timeout ?? DEFAULT_TIMEOUT) + 15) * 1000);
  const raw = rawResponse.body;
  // Node 原始响应不会自动解压；同时兼容未声明编码但正文确为 gzip 的既有代理回包。
  let decoded = raw;
  if (raw[0] === 0x1f && raw[1] === 0x8b) {
    try {
      decoded = gunzipSync(raw);
    } catch (error) {
      if (rawResponse.statusCode < 200 || rawResponse.statusCode >= 300) {
        throw engineHttpError(rawResponse.statusCode, Buffer.alloc(0));
      }
      throw new Error(`引擎函数 gzip 响应无法解压：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (rawResponse.statusCode < 200 || rawResponse.statusCode >= 300) {
    throw engineHttpError(rawResponse.statusCode, decoded);
  }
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

interface RawHttpResponse {
  statusCode: number;
  body: Buffer;
}

/** 单次原始 HTTP 请求；绝对计时器覆盖建连、等响应头与完整读取正文。 */
function requestRawResponse(url: URL, body: Buffer, token: string, timeoutMs: number): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === "https:" ? https : url.protocol === "http:" ? http : null;
    if (!transport) {
      reject(new Error(`不支持的引擎协议：${url.protocol}`));
      return;
    }
    let settled = false;
    let responseStatusCode: number | undefined;
    const finish = (error?: Error, response?: RawHttpResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(response!);
    };
    const request = transport.request(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-encoding": "gzip",
        "accept-encoding": "gzip",
        "content-length": body.length,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    }, (response) => {
      responseStatusCode = response.statusCode;
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      response.once("aborted", () => {
        if (response.statusCode && (response.statusCode < 200 || response.statusCode >= 300)) {
          finish(engineHttpError(response.statusCode, Buffer.concat(chunks)));
        } else finish(new Error("引擎函数响应未完整接收（连接中断）"));
      });
      response.once("error", (error) => {
        if (response.statusCode && (response.statusCode < 200 || response.statusCode >= 300)) {
          finish(engineHttpError(response.statusCode, Buffer.concat(chunks)));
        } else finish(new Error(`引擎函数响应读取失败：${error.message}`));
      });
      response.once("end", () => {
        if (!response.complete) {
          finish(new Error("引擎函数响应未完整接收"));
          return;
        }
        finish(undefined, {
          statusCode: response.statusCode ?? 0,
          body: Buffer.concat(chunks),
        });
      });
    });
    const timer = setTimeout(() => {
      const statusCode = responseStatusCode;
      const error = statusCode !== undefined && (statusCode < 200 || statusCode >= 300)
        ? engineHttpError(statusCode, Buffer.alloc(0))
        : Object.assign(new Error("引擎函数请求超时"), { name: "TimeoutError" });
      finish(error);
      request.destroy(error);
    }, timeoutMs);
    request.once("error", (error) => finish(error.name === "TimeoutError" ? error : new Error(`引擎函数请求失败：${error.message}`)));
    request.end(body);
  });
}

function engineHttpError(statusCode: number, body: Buffer): Error {
  const diagnostic = body[0] === 0x1f && body[1] === 0x8b ? "" : body.toString("utf8").slice(0, 300);
  return new Error(`引擎函数返回 ${statusCode}：${diagnostic}`);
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
