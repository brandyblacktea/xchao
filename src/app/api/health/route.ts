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
    const { createHash } = await import("node:crypto");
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

    /**
     * 附加维度：连接端点（**不进 fingerprint**）。
     *
     * 为什么单独一格、不并进指纹：`fingerprint` 的口径由审阅方定死为
     * `[system_identifier, current_database()]`，并有一条测试要求
     * 「同库写入和连接地址变化不改变指纹」。那个约束是对的——
     * `inet_server_addr()` 这类**运行时连接属性**会随负载均衡/pooler 重连漂移，
     * 拿它当身份就会把同一个库判成两个。
     *
     * 但这里取的是 `DATABASE_URL` 里的**配置域名**，不是运行时地址：
     * 它只在改部署配置时才变，性质与 `inet_server_addr()` 不同。
     *
     * 需要它的原因：`system_identifier` 是 **Postgres 实例**属性，而 Neon 的分支是
     * 同一实例上的 copy-on-write 克隆——很可能共享该值，库名也通常都叫 `neondb`。
     * 两者一叠加，「建了独立分支库」与「根本没建」在 fingerprint 上一样，
     * 站主会以为没配好。Neon 每个分支有自己的 compute endpoint，域名不同。
     *
     * 所以：`fingerprint` 保持原口径（稳定身份），`endpoint` 另给一格供人比对。
     * 判定逻辑会**同时看两者**，但不会因为 endpoint 变了就说「库变了」。
     *
     * 安全：只回哈希，不回域名原文、不回连接串。
     */
    const endpoint = ((): string | null => {
      try {
        const url = process.env.DATABASE_URL ?? process.env.DATABASE_URL_UNPOOLED ?? "";
        if (!url) return null;
        const host = new URL(url).hostname;
        return host ? createHash("sha256").update(host).digest("hex").slice(0, 12) : null;
      } catch {
        return null; // PGlite 这类没有 URL 的驱动
      }
    })();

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
      /**
       * 连接域名的哈希（不含原文）。**不参与 fingerprint**——
       * 用途是：当两侧 fingerprint 相同时，看 endpoint 是否也不同，
       * 以判断「是同一个库」还是「同实例的不同 Neon 分支」。
       */
      endpoint,
      users: Number(ident["users"] ?? 0),
      saves: Number(ident["saves"] ?? 0),
      events: Number(ident["events"] ?? 0),
    };
  } catch (err) {
    return {
      probed: true,
      reachable: false,
      ms: Date.now() - started,
      reason: err instanceof Error ? err.message.slice(0, 200) : String(err),
    };
  }
}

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
  // 库指纹同样按需（要连库，不该被随便刷）；`?db=1` 才探
  const wantDb = new URL(request.url).searchParams.get("db") === "1";
  const dbProbe = wantDb ? await probeDb() : null;

  const ready =
    (!isProduction() || (checks.appPassword && checks.appSecret && checks.database)) &&
    // 探了就得算数：对端不通 = 下不了旨，不能还报绿
    (!engineProbe || engineProbe.reachable) &&
    (!dbProbe || dbProbe.reachable === true);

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
    },
    { headers: { "cache-control": "no-store" } },
  );
}
