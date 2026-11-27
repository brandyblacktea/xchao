import { createHash, timingSafeEqual } from "node:crypto";

import { getCurrentUser } from "@/auth/current-user";
import { isAuthDisabled, isProduction, resolveSessionSecret } from "@/auth/env";
import { SESSION_COOKIE, verifySession } from "@/auth/session";
import { parseV2StatusRoutesMode } from "@/engine-client/v2/local-route-runtime";
import { StateDeltaV2Error } from "@/engine-client/v2/protocol";
import {
  createRemoteReadOnlyStatusTransport,
  parseRemoteHostClientConfig,
  type RemoteHostClientConfig,
} from "@/engine-client/v2/remote-host-transport";
import { logInternalError, newInternalErrorId } from "@/lib/api-error";

/** 定长 SHA-256 常量时间比对：不泄露令牌长度与首字节差异。 */
function constantTimeTokenMatch(given: string, expected: string): boolean {
  if (!given || !expected) return false;
  const a = createHash("sha256").update(given, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

/** 从 Cookie 请求头里取出指定键的值（供无 next/headers 上下文时直接验签）。 */
function readCookieValue(cookieHeader: string | null, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      const raw = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return undefined;
}

/**
 * 校验 `?db=1` / `?engine=1` 真实探活权限（SPEC §5.8）：
 * - 本地免鉴权开发态：放行；
 * - 生产态（或开启口令态）：允许已登录会话 Cookie，或 `Authorization: Bearer <HEALTH_PROBE_TOKEN | CRON_SECRET>`；
 * - 两者皆无则 Fail-Closed 拒绝，防止匿名刷库/刷引擎与内部计数暴露。
 */
async function isProbeAuthorized(request: Request): Promise<boolean> {
  if (isAuthDisabled()) return true;

  // 1. 运维探活 Bearer 令牌（优先专用 HEALTH_PROBE_TOKEN，兼容复用 CRON_SECRET）
  const authHeader = request.headers.get("authorization") ?? "";
  if (authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice("Bearer ".length).trim();
    const candidates = [process.env.HEALTH_PROBE_TOKEN ?? "", process.env.CRON_SECRET ?? ""]
      .map((v) => v.trim())
      .filter((v) => v.length > 0);
    for (const expected of candidates) {
      if (constantTimeTokenMatch(token, expected)) return true;
    }
  }

  // 2. 已登录有效会话 Cookie（先直接从请求头验签，再回退 Next 请求上下文）
  const secret = resolveSessionSecret();
  if (secret) {
    const cookieToken = readCookieValue(request.headers.get("cookie"), SESSION_COOKIE);
    if (cookieToken && verifySession(cookieToken, secret, Date.now())) return true;
  }
  try {
    const user = await getCurrentUser();
    if (user) return true;
  } catch {
    // 非 Next 请求上下文（如部分纯单测）直接视为无会话
  }

  return false;
}

/**
 * 探针失败对外的 reason 只给「粗分类 + 编号」：原始异常 message 可能带内部主机名、库名、SQL 片段。
 * 原始错误经 redactLog 脱敏后带同一编号写服务端日志，排查靠编号对上号。
 */
function probeFailureReason(err: unknown, area: string, category: string): string {
  const id = newInternalErrorId();
  logInternalError(err, area, id);
  return `${category}（编号 ${id}）`;
}

function errText(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

/** 超时指纹：AbortSignal.timeout 与各驱动/引擎可能用的字样都覆盖。 */
function looksLikeTimeout(err: unknown): boolean {
  return /timeout|timed out|aborted|超时|ETIMEDOUT|57014/i.test(errText(err));
}

/** 连接失败指纹：拒绝连接、域名解析失败、网络不可达、连接被重置。 */
function looksLikeConnectionFailure(err: unknown): boolean {
  return /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ECONNRESET|fetch failed|connect/i.test(errText(err));
}

/**
 * 只读库探针。指纹只包含稳定的实例标识和库名，不包含行数或服务器地址：
 * 行数会随正常写入变化，地址也会随连接变化，把它们算进去会把同库误判成隔离。
 * Neon 分支可能共享实例标识，相同指纹只能表示未证实隔离；无稳定标识也不能放行。
 */
async function probeDb(timeoutMs = 8000): Promise<Record<string, unknown>> {
  if (!(process.env.DATABASE_URL ?? "")) return { probed: true, reachable: false, reason: "未配 DATABASE_URL" };
  const started = Date.now();
  try {
    const { getDb } = await import("@/db");
    const { sql } = await import("drizzle-orm");
    const db = getDb();

    const run = async (q: ReturnType<typeof sql>): Promise<Record<string, unknown>> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const res = await Promise.race([
          db.execute(q),
          new Promise<never>((_, rej) => {
            timer = setTimeout(() => rej(new Error("库探活超时")), timeoutMs);
          }),
        ]);
        // postgres-js 返回行数组，PGlite 返回 { rows }；两种驱动都必须读到实际结果。
        const rows = Array.isArray(res) ? res : (res as { rows?: Record<string, unknown>[] }).rows;
        if (!rows?.[0]) throw new Error("库探针未返回结果");
        return rows[0] as Record<string, unknown>;
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    // system_identifier 在某些托管 PG（或权限不足时）取不到——取不到就退化为空，
    // 无稳定身份时返回空指纹，调用方只能判 unknown，不能用内容差异代替身份。
    let sysid = "";
    try {
      const r = await run(sql`select system_identifier::text as v from pg_control_system()`);
      sysid = String(r["v"] ?? "");
    } catch {
      sysid = "";
    }

    const ident = await run(sql`
      select current_database() as db_name,
             (select count(*) from app_user) as users,
             (select count(*) from save) as saves,
             (select count(*) from event_log) as events`);

    if (!ident["db_name"]) throw new Error("库探针缺少数据库名");
    const fingerprint = sysid
      ? createHash("sha256").update(JSON.stringify([sysid, String(ident["db_name"])]))
          .digest("hex").slice(0, 24)
      : null;

    return {
      probed: true,
      reachable: true,
      ms: Date.now() - started,
      // 相同指纹不证明共享，但不能据此放行预览写入；不同稳定身份才证明隔离。
      fingerprint,
      /** false 时指纹为空，隔离检查必须给 unknown */
      hasSysid: sysid.length > 0,
      users: Number(ident["users"] ?? 0),
      saves: Number(ident["saves"] ?? 0),
      events: Number(ident["events"] ?? 0),
    };
  } catch (err) {
    const reason = probeFailureReason(
      err,
      "GET /api/health?db=1",
      looksLikeTimeout(err) ? "超时" : looksLikeConnectionFailure(err) ? "连接失败" : "数据库不可用",
    );
    return { probed: true, reachable: false, ms: Date.now() - started, reason };
  }
}

/**
 * 引擎探活（审阅补）。
 *
 * W1 上线时踩过：网页端已是 W1、`ENGINE_BASE_URL` 也配了，但对端的引擎项目
 * 生产部署里根本没有 `api/engine`，而且还被 Vercel 的鉴权墙挡着——两个独立的断点，
 * 健康检查却照报 `ok:true`，因为它只看环境变量「设没设」，不看对端「通不通」。
 *
 * 所以加一次真实往返。默认不探；带 `?engine=1` 且通过探活鉴权才做一次真实往返。
 */
async function probeEngine(timeoutMs = 5000) {
  const base = (process.env.ENGINE_BASE_URL ?? "").replace(/\/+$/, "");
  const token = process.env.ENGINE_TOKEN ?? "";
  if (!base) return { probed: true, reachable: false, reason: "未配 ENGINE_BASE_URL" };

  const started = Date.now();
  try {
    const res = await fetch(`${base}/api/engine`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(timeoutMs),
    });
    const ms = Date.now() - started;
    if (!res.ok) {
      // 401 + HTML ≈ 撞上了 Vercel 的部署保护，不是我们的 token 不对
      const body = (await res.text().catch(() => "")).slice(0, 200);
      const looksLikeAuthWall = res.status === 401 && /<html|Authentication/i.test(body);
      const reason = probeFailureReason(
        { status: res.status, body, looksLikeAuthWall },
        "GET /api/health?engine=1",
        looksLikeAuthWall ? "被 Vercel 部署保护挡住，HTTP 非 200" : "HTTP 非 200",
      );
      return { probed: true, reachable: false, status: res.status, ms, reason };
    }
    let json: Record<string, unknown>;
    try {
      json = (await res.json()) as Record<string, unknown>;
    } catch (err) {
      // 200 但响应不是 JSON：引擎项目没部署对/被别的服务占了
      const reason = probeFailureReason(err, "GET /api/health?engine=1", "响应不是合法 JSON");
      return { probed: true, reachable: false, status: res.status, ms, reason };
    }
    return {
      probed: true,
      reachable: true,
      status: res.status,
      ms,
      python: json.python,
      numpy: json.numpy,
      // 引擎文件缺一个都会让下旨崩在半路，顺手核一遍
      engineFilesOk: Object.values((json.engineFiles ?? {}) as Record<string, boolean>).every(Boolean),
      manifestOk: json.manifestOk === true,
      currentArtifactId: typeof json.currentArtifactId === "string" ? json.currentArtifactId : null,
    };
  } catch (err) {
    const reason = probeFailureReason(
      err,
      "GET /api/health?engine=1",
      looksLikeTimeout(err) ? "超时" : looksLikeConnectionFailure(err) ? "连接失败" : "引擎不可用",
    );
    return { probed: true, reachable: false, ms: Date.now() - started, reason };
  }
}

/**
 * 线上 V2 只读宿主受控灰度深探针（`?v2host=1`，仅认证调用方可见）：
 * - `off` 态：绝不外连任何宿主，直接返回 `{ enabled: false, mode: "off" }`；
 * - `opt_in` 态：校验远端宿主配置并以 5s 有界超时调 `GET /v2/host/diag`，核验 TLS、鉴权与清单。
 */
async function probeV2Host(timeoutMs = 5_000): Promise<{
  probed: true;
  enabled: boolean;
  mode: "off" | "opt_in";
  reachable?: boolean;
  status?: number;
  ms?: number;
  python?: string | null;
  numpy?: string | null;
  manifestOk?: boolean;
  currentArtifactId?: string | null;
  newSaveArtifactId?: string | null;
  allowedArtifacts?: string[];
  activeJobs?: number;
  maxConcurrentJobs?: number;
  usedMemoryBytes?: number;
  maxMemoryBytes?: number;
  reason?: string;
}> {
  const mode = parseV2StatusRoutesMode(process.env);
  if (mode === "off") {
    return { probed: true, enabled: false, mode: "off" };
  }

  let hostConfig: RemoteHostClientConfig;
  try {
    hostConfig = parseRemoteHostClientConfig(process.env);
  } catch (err) {
    const reason = probeFailureReason(err, "GET /api/health?v2host=1", "V2 宿主配置无效");
    return { probed: true, enabled: true, mode: "opt_in", reachable: false, reason };
  }

  const started = Date.now();
  try {
    const transport = createRemoteReadOnlyStatusTransport(hostConfig);
    const diag = await transport.probeDiag(timeoutMs);
    const ms = Date.now() - started;
    return {
      probed: true,
      enabled: true,
      mode: "opt_in",
      reachable: true,
      status: 200,
      ms,
      python: typeof diag.python === "string" ? diag.python : null,
      numpy: typeof diag.numpy === "string" ? diag.numpy : null,
      manifestOk: diag.manifestOk === true,
      currentArtifactId: typeof diag.currentArtifactId === "string" ? diag.currentArtifactId : null,
      newSaveArtifactId: typeof diag.newSaveArtifactId === "string" ? diag.newSaveArtifactId : null,
      allowedArtifacts: Array.isArray(diag.allowedArtifacts)
        ? diag.allowedArtifacts.filter((item): item is string => typeof item === "string")
        : [],
      activeJobs: typeof diag.activeJobs === "number" ? diag.activeJobs : 0,
      maxConcurrentJobs: typeof diag.maxConcurrentJobs === "number" ? diag.maxConcurrentJobs : 0,
      usedMemoryBytes: typeof diag.usedMemoryBytes === "number" ? diag.usedMemoryBytes : 0,
      maxMemoryBytes: typeof diag.maxMemoryBytes === "number" ? diag.maxMemoryBytes : 0,
    };
  } catch (err) {
    const category =
      err instanceof StateDeltaV2Error
        ? err.code === "ATTEMPT_DEADLINE"
          ? "超时"
          : err.code === "UNAUTHORIZED"
            ? "V2 宿主鉴权或证书失败"
            : err.code === "FORBIDDEN"
              ? "V2 宿主地址受安全策略拒绝"
              : looksLikeConnectionFailure(err)
                ? "连接失败"
                : "V2 宿主不可用"
        : looksLikeTimeout(err)
          ? "超时"
          : looksLikeConnectionFailure(err)
            ? "连接失败"
            : "V2 宿主不可用";
    const reason = probeFailureReason(err, "GET /api/health?v2host=1", category);
    return {
      probed: true,
      enabled: true,
      mode: "opt_in",
      reachable: false,
      ms: Date.now() - started,
      reason,
    };
  }
}

/**
 * 健康检查：
 * - 不带参数：公开回答「配置齐不齐」，绝不回显任何密钥的值，也不连库/不触引擎。
 * - 带 `?db=1`、`?engine=1` 或 `?v2host=1`：生产态须已登录会话或携带有效探活 Bearer 令牌，未授权直接 401。
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const wantProbe = url.searchParams.get("engine") === "1";
  const wantDb = url.searchParams.get("db") === "1";
  const wantV2Host = url.searchParams.get("v2host") === "1";

  if ((wantProbe || wantDb || wantV2Host) && !(await isProbeAuthorized(request))) {
    return Response.json(
      { ok: false, error: "探针鉴权失败：请登录后或携带探活凭据访问" },
      { status: 401, headers: { "cache-control": "no-store" } },
    );
  }

  const checks = {
    appPassword: (process.env.APP_PASSWORD ?? "").length > 0,
    appSecret: (process.env.APP_SECRET ?? "").length > 0,
    database: (process.env.DATABASE_URL ?? "").length > 0,
    databaseUnpooled: (process.env.DATABASE_URL_UNPOOLED ?? "").length > 0,
    cronSecret: (process.env.CRON_SECRET ?? "").length > 0,
    // 引擎函数在另一个 Vercel 项目里；没配就等于下不了旨
    engine: (process.env.ENGINE_BASE_URL ?? "").length > 0,
    engineToken: (process.env.ENGINE_TOKEN ?? "").length > 0,
  };

  // 默认不探引擎；`?engine=1` 才做一次真实往返
  const engineProbe = wantProbe ? await probeEngine() : null;
  // 库指纹同样按需；`?db=1` 才探
  const dbProbe = wantDb ? await probeDb() : null;
  // 线上 V2 只读宿主按需探测；off 态不触宿主
  const v2HostProbe = wantV2Host ? await probeV2Host() : null;

  const ready =
    (!isProduction() || (checks.appPassword && checks.appSecret && checks.database)) &&
    // 探了就得算数：对端不通 = 下不了旨，不能还报绿；manifestOk 不是 true 时 ok 必须为 false (R7)
    (!engineProbe || (engineProbe.reachable && engineProbe.manifestOk === true)) &&
    (!dbProbe || dbProbe.reachable === true) &&
    (!v2HostProbe || !v2HostProbe.enabled || (v2HostProbe.reachable === true && v2HostProbe.manifestOk === true));

  return Response.json(
    {
      ok: ready,
      stage: "W1",
      environment: isProduction() ? "production" : "development",
      authDisabled: isAuthDisabled(),
      engineTransport: (process.env.ENGINE_BASE_URL ?? "").length > 0 ? "http" : "local",
      sessionSecretSource: (process.env.APP_SECRET ?? "").length > 0 ? "env" : "dev-fallback",
      checks,
      ...(engineProbe ? { engineProbe } : {}),
      ...(dbProbe ? { dbProbe } : {}),
      ...(v2HostProbe ? { v2HostProbe } : {}),
    },
    { headers: { "cache-control": "no-store" } },
  );
}
