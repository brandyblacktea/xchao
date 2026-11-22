#!/usr/bin/env node
/**
 * 预览库隔离核查：比对两个部署的库指纹，判定是否指向同一个库。
 *
 * **零依赖**——只用 Node 内置 `node:fs` 与全局 `fetch`，`node` 直接跑，不需要 tsx、
 * 不需要 node_modules、不需要在仓库根目录。
 *
 * ## 安全凭据输入（SPEC §5.8 · 生产深探活鉴权）
 *
 * 生产态 `GET /api/health?db=1` 要求有效登录会话 Cookie 或运维 Bearer 令牌
 * （`HEALTH_PROBE_TOKEN` / `CRON_SECRET`），无凭据一律返回 401。
 * 为避免凭据进入进程命令行（`ps`）或 shell 历史，**禁止明文命令行参数传密钥**，
 * 两端目标各自独立通过环境变量或受限凭据文件提供：
 *
 *   # 方式 A：独立环境变量（默认读取 XCHAO_PROD_PROBE_TOKEN / XCHAO_PREVIEW_PROBE_TOKEN）
 *   XCHAO_PROD_PROBE_TOKEN=... XCHAO_PREVIEW_PROBE_TOKEN=... \
 *     node scripts/check-preview-db.mjs \
 *       --prod https://xchao-alpha.vercel.app --preview https://<目标域名>
 *
 *   # 方式 B：指定自定义环境变量名或受限单行令牌/会话文件
 *   node scripts/check-preview-db.mjs \
 *     --prod https://xchao-alpha.vercel.app --prod-token-file /run/secrets/prod_probe \
 *     --preview https://<目标域名> --preview-cookie-file /run/secrets/preview_session
 *
 * 判据来自 `GET /api/health?db=1` 的 `dbProbe.fingerprint`（只读探针）：
 * - 稳定指纹相同 → shared（同源或共享，尚未证实隔离）→ 禁止预览写入
 * - 两侧均有稳定身份且指纹不同 → isolated → 可以继续
 * - 缺少稳定身份 → unknown → 不能用内容差异证明隔离
 * - 任一侧 401 / 不可达 / 无 dbProbe → unknown → **这不是通过，是没测成**
 *
 * 退出码：0 只有 isolated 才给；1 = shared/unknown（含 401）；2 = 参数或凭据输入不合法。
 */

import { readFileSync } from "node:fs";

const DEFAULT_TOKEN_ENV = {
  prod: "XCHAO_PROD_PROBE_TOKEN",
  preview: "XCHAO_PREVIEW_PROBE_TOKEN",
};

const DEFAULT_COOKIE_ENV = {
  prod: "XCHAO_PROD_PROBE_COOKIE",
  preview: "XCHAO_PREVIEW_PROBE_COOKIE",
};

const FORBIDDEN_PLAINTEXT_FLAGS = new Set([
  "--token",
  "--prod-token",
  "--preview-token",
  "--cookie",
  "--prod-cookie",
  "--preview-cookie",
]);

export class CliInputError extends Error {
  constructor(message) {
    super(message);
    this.name = "CliInputError";
  }
}

/** 纯判定（导出的形式便于单测；此文件也可被 import）。 */
export function decide(prod, preview) {
  const unknown = (message) => ({ verdict: "unknown", message, prod: prod ?? undefined, preview: preview ?? undefined });

  if (!prod || !preview) {
    return unknown("至少一侧没有返回 dbProbe——探针还没部署到那里（这不是「通过」，是「没测成」）");
  }
  if (!prod.reachable || !preview.reachable) {
    const which = !prod.reachable ? "生产" : "预览";
    const bad = !prod.reachable ? prod : preview;
    return unknown(`${which}端探针连不上库：${bad.reason ?? "原因不详"}`);
  }
  // 指纹必须两侧都非空才谈得上「不同」。少了这条，空指纹会被当成「不一样」
  // 判成 isolated —— 那是 fail open，比判不了更坏。
  if (!prod.fingerprint || !preview.fingerprint) {
    return unknown("有一侧没拿到指纹（dbProbe.fingerprint 为空），无法判定是否同一个库");
  }
  if (!prod.probed || !preview.probed || !prod.hasSysid || !preview.hasSysid) {
    return unknown("至少一侧缺少稳定数据库身份，不能用行数或内容差异证明隔离；禁止预览写入测试");
  }
  if (prod.fingerprint === preview.fingerprint) {
    return {
      verdict: "shared",
      message:
        `两侧指纹相同（${prod.fingerprint}）——可能共享数据库或来自同一实例分支，尚未证实隔离。` +
        "禁止在预览上做任何写入测试（尚不能排除建档/下旨/存 key 落进生产数据）。",
      prod,
      preview,
    };
  }
  return {
    verdict: "isolated",
    message:
      `两侧指纹不同（生产 ${prod.fingerprint} / 预览 ${preview.fingerprint}）——稳定数据库身份不同，已隔离，可以做预览写入与调度测试。`,
    prod,
    preview,
  };
}

/** 校验目标 URL 合法性，拒绝非 http(s) 与内嵌 user:pass 凭据。 */
function validateTargetUrl(label, rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CliInputError(`${label}地址不是合法 URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CliInputError(`${label}地址仅支持 http:// 或 https://`);
  }
  if (parsed.username || parsed.password) {
    throw new CliInputError(`${label}地址禁止内嵌用户名或密码，请通过独立环境变量或凭据文件鉴权`);
  }
  return parsed.toString().replace(/\/+$/, "");
}

/** 校验自定义环境变量名格式，防止把明文令牌误塞进 --*-token-env。 */
function validateEnvName(flag, name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new CliInputError(`${flag} 只能传入环境变量名（如 XCHAO_PROD_PROBE_TOKEN），禁止直接传凭据明文`);
  }
  return name;
}

/** 解析命令行参数（显式拒绝任何明文令牌/Cookie 开关）。 */
export function parseCliArgs(argv) {
  const values = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (!raw || !raw.startsWith("--")) {
      throw new CliInputError(`不认识的位置参数：${raw}`);
    }
    const eqIdx = raw.indexOf("=");
    const flag = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
    if (FORBIDDEN_PLAINTEXT_FLAGS.has(flag)) {
      throw new CliInputError(
        `安全拒绝：禁止使用 ${flag} 在命令行明文传凭据；请改用环境变量（如 XCHAO_PROD_PROBE_TOKEN / XCHAO_PREVIEW_PROBE_TOKEN）或 ${flag}-file / ${flag}-env`,
      );
    }
    const allowedFlags = new Set([
      "--prod",
      "--preview",
      "--prod-token-env",
      "--preview-token-env",
      "--prod-token-file",
      "--preview-token-file",
      "--prod-cookie-env",
      "--preview-cookie-env",
      "--prod-cookie-file",
      "--preview-cookie-file",
    ]);
    if (!allowedFlags.has(flag)) {
      throw new CliInputError(`不认识的参数：${flag}`);
    }
    let val;
    if (eqIdx >= 0) {
      val = raw.slice(eqIdx + 1);
    } else {
      val = argv[i + 1];
      i += 1;
    }
    if (!val || val.startsWith("--")) {
      throw new CliInputError(`参数 ${flag} 缺少取值`);
    }
    values.set(flag, val);
  }

  const prodRaw = values.get("--prod") ?? "https://xchao-alpha.vercel.app";
  const previewRaw = values.get("--preview");
  if (!previewRaw) {
    throw new CliInputError("缺少必填参数 --preview <目标URL>");
  }

  return {
    prodUrl: validateTargetUrl("生产", prodRaw),
    previewUrl: validateTargetUrl("预览", previewRaw),
    prod: {
      tokenEnv: values.has("--prod-token-env") ? validateEnvName("--prod-token-env", values.get("--prod-token-env")) : null,
      tokenFile: values.get("--prod-token-file") ?? null,
      cookieEnv: values.has("--prod-cookie-env") ? validateEnvName("--prod-cookie-env", values.get("--prod-cookie-env")) : null,
      cookieFile: values.get("--prod-cookie-file") ?? null,
    },
    preview: {
      tokenEnv: values.has("--preview-token-env") ? validateEnvName("--preview-token-env", values.get("--preview-token-env")) : null,
      tokenFile: values.get("--preview-token-file") ?? null,
      cookieEnv: values.has("--preview-cookie-env") ? validateEnvName("--preview-cookie-env", values.get("--preview-cookie-env")) : null,
      cookieFile: values.get("--preview-cookie-file") ?? null,
    },
  };
}

function readSecretFile(label, filePath) {
  let content;
  try {
    content = readFileSync(filePath, "utf8").trim();
  } catch {
    throw new CliInputError(`${label}凭据文件无法读取`);
  }
  if (!content) {
    throw new CliInputError(`${label}凭据文件为空`);
  }
  if (/[\r\n]/.test(content)) {
    throw new CliInputError(`${label}凭据文件只能包含单行凭据`);
  }
  return content;
}

function formatCookieHeader(rawCookie) {
  const trimmed = rawCookie.trim();
  return trimmed.includes("=") ? trimmed : `xchao_session=${trimmed}`;
}

/**
 * 为单个目标解析出请求鉴权头与脱敏摘要（绝不向日志/返回值暴露明文值）。
 *
 * 规则：
 * - 若显式指定 `--*-token-file`/`--*-token-env`/`--*-cookie-file`/`--*-cookie-env`，
 *   仅允许指定一种来源，且所指文件/环境变量必须非空（不静默退化为无凭据）。
 * - 未显式指定时，按默认环境变量 `XCHAO_<TARGET>_PROBE_TOKEN` / `XCHAO_<TARGET>_PROBE_COOKIE` 读取；
 *   两者同时存在则拒绝以防误配；均为空则以 `mode: "none"` 发出无凭据探活（受保护端返回 401）。
 */
export function resolveTargetAuth(target, spec, env = process.env) {
  const label = target === "prod" ? "生产" : "预览";
  const explicitSources = [
    spec.tokenEnv ? "tokenEnv" : null,
    spec.tokenFile ? "tokenFile" : null,
    spec.cookieEnv ? "cookieEnv" : null,
    spec.cookieFile ? "cookieFile" : null,
  ].filter(Boolean);

  if (explicitSources.length > 1) {
    throw new CliInputError(`${label}端只能指定一种凭据来源（token/cookie 的 env 或 file 不可混用）`);
  }

  if (spec.tokenFile) {
    const token = readSecretFile(`${label} Bearer `, spec.tokenFile);
    return { mode: "bearer", source: "file", headers: { authorization: `Bearer ${token}` } };
  }
  if (spec.cookieFile) {
    const cookie = readSecretFile(`${label} Cookie `, spec.cookieFile);
    return { mode: "cookie", source: "file", headers: { cookie: formatCookieHeader(cookie) } };
  }
  if (spec.tokenEnv) {
    const token = String(env[spec.tokenEnv] ?? "").trim();
    if (!token) throw new CliInputError(`${label}端指定的环境变量 ${spec.tokenEnv} 未设置或为空`);
    return { mode: "bearer", source: `env:${spec.tokenEnv}`, headers: { authorization: `Bearer ${token}` } };
  }
  if (spec.cookieEnv) {
    const cookie = String(env[spec.cookieEnv] ?? "").trim();
    if (!cookie) throw new CliInputError(`${label}端指定的环境变量 ${spec.cookieEnv} 未设置或为空`);
    return { mode: "cookie", source: `env:${spec.cookieEnv}`, headers: { cookie: formatCookieHeader(cookie) } };
  }

  // 默认独立环境变量
  const defaultTokenName = DEFAULT_TOKEN_ENV[target];
  const defaultCookieName = DEFAULT_COOKIE_ENV[target];
  const defaultToken = String(env[defaultTokenName] ?? "").trim();
  const defaultCookie = String(env[defaultCookieName] ?? "").trim();
  if (defaultToken && defaultCookie) {
    throw new CliInputError(`${label}端同时设置了 ${defaultTokenName} 与 ${defaultCookieName}，请只保留一种`);
  }
  if (defaultToken) {
    return { mode: "bearer", source: `env:${defaultTokenName}`, headers: { authorization: `Bearer ${defaultToken}` } };
  }
  if (defaultCookie) {
    return { mode: "cookie", source: `env:${defaultCookieName}`, headers: { cookie: formatCookieHeader(defaultCookie) } };
  }
  return { mode: "none", source: "none", headers: {} };
}

/** 请求目标端 `GET /api/health?db=1`（禁用重定向，避免向第三方转发鉴权头）。 */
export async function probeTarget(baseUrl, auth = { mode: "none", source: "none", headers: {} }, timeoutMs = 15000) {
  const base = String(baseUrl).replace(/\/+$/, "");
  try {
    const res = await fetch(`${base}/api/health?db=1`, {
      method: "GET",
      headers: {
        accept: "application/json",
        ...(auth?.headers ?? {}),
      },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 401) {
      return {
        probed: false,
        reachable: false,
        reason: "HTTP 401（深探活需要鉴权：请为独立目标设置 XCHAO_PROD_PROBE_TOKEN / XCHAO_PREVIEW_PROBE_TOKEN 或对应凭据文件）",
      };
    }
    if (!res.ok) return { probed: false, reachable: false, reason: `HTTP ${res.status}` };
    const body = await res.json();
    return body.dbProbe ?? null;
  } catch (err) {
    return { probed: false, reachable: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

async function main() {
  let opts;
  let prodAuth;
  let previewAuth;
  try {
    opts = parseCliArgs(process.argv.slice(2));
    prodAuth = resolveTargetAuth("prod", opts.prod, process.env);
    previewAuth = resolveTargetAuth("preview", opts.preview, process.env);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error(
      "用法：XCHAO_PROD_PROBE_TOKEN=... XCHAO_PREVIEW_PROBE_TOKEN=... node scripts/check-preview-db.mjs --prod <生产URL> --preview <预览URL>",
    );
    process.exit(2);
  }

  console.log(`生产  ${opts.prodUrl}  (auth=${prodAuth.mode}, source=${prodAuth.source})`);
  console.log(`预览  ${opts.previewUrl}  (auth=${previewAuth.mode}, source=${previewAuth.source})`);
  const [prod, preview] = await Promise.all([
    probeTarget(opts.prodUrl, prodAuth),
    probeTarget(opts.previewUrl, previewAuth),
  ]);
  const v = decide(prod, preview);

  const line = (label, p) =>
    !p
      ? `${label}  （无 dbProbe → 该部署还没有 ?db=1 探针）`
      : `${label}  probed=${p.probed ?? false} reachable=${p.reachable ?? false} fingerprint=${p.fingerprint ?? "—"} hasSysid=${p.hasSysid ?? "—"} ` +
        `users=${p.users ?? "—"} saves=${p.saves ?? "—"} events=${p.events ?? "—"}` +
        (p.reason ? ` reason=${p.reason}` : "");
  console.log("\n" + line("生产", prod));
  console.log(line("预览", preview));
  console.log(`\n结论：${v.verdict}\n${v.message}`);

  process.exit(v.verdict === "isolated" ? 0 : 1);
}

// 只在直接执行时跑 main（被 import 时不触发）
if (process.argv[1] && !process.argv[1].endsWith("preview-db-isolation.test.ts")) {
  const isDirectRun = /check-preview-db\.(mjs|ts)$/.test(process.argv[1]);
  if (isDirectRun) void main();
}
