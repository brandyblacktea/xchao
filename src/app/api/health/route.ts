import { isAuthDisabled, isProduction } from "@/auth/env";

/**
 * 引擎探活（审阅补）。
 *
 * W1 上线时踩过：网页端已是 W1、`ENGINE_BASE_URL` 也配了，但对端的引擎项目
 * 生产部署里根本没有 `api/engine`，而且还被 Vercel 的鉴权墙挡着——两个独立的断点，
 * 健康检查却照报 `ok:true`，因为它只看环境变量「设没设」，不看对端「通不通」。
 *
 * 所以加一次真实往返。默认不探（这个端点是公开的，每次都探等于给引擎开了一个
 * 免费调用入口）；要探就显式 `?engine=1`，部署后手点一次。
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
      return {
        probed: true,
        reachable: false,
        status: res.status,
        ms,
        reason: looksLikeAuthWall
          ? "被 Vercel 部署保护挡住（不是 token 问题）：关掉引擎项目的 Vercel Authentication，或改用 Protection Bypass"
          : `引擎返回 ${res.status}：${body}`,
      };
    }
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return {
      probed: true,
      reachable: true,
      status: res.status,
      ms,
      python: json.python,
      numpy: json.numpy,
      // 引擎文件缺一个都会让下旨崩在半路，顺手核一遍
      engineFilesOk: Object.values((json.engineFiles ?? {}) as Record<string, boolean>).every(Boolean),
    };
  } catch (err) {
    return {
      probed: true,
      reachable: false,
      ms: Date.now() - started,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * 健康检查：只回答「配置齐不齐」，绝不回显任何密钥的值。
 * 部署后第一件事就是打开它，比看 503 页面快。
 */
export async function GET(request: Request) {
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
  const wantProbe = new URL(request.url).searchParams.get("engine") === "1";
  const engineProbe = wantProbe ? await probeEngine() : null;

  const ready =
    (!isProduction() || (checks.appPassword && checks.appSecret && checks.database)) &&
    // 探了就得算数：对端不通 = 下不了旨，不能还报绿
    (!engineProbe || engineProbe.reachable);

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
    },
    { headers: { "cache-control": "no-store" } },
  );
}
