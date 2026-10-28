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
 * 库指纹：连一次库，回报**不含任何敏感信息**的几样东西。
 *
 * 为什么需要它：`checks.database` 只看「连接串设没设」，分不出两个部署是不是
 * 指向**同一个库**。而 `spec/运维现状.md` §4 记着一个隐患——预览与生产共用同一个
 * Neon 库。共用的话，预览上的任何写入（建档、下旨、存 API key）都会落进生产数据，
 * 且两边 `APP_SECRET` 不同、解不开对方存的 key。
 *
 * **为什么不用「结构哈希 / 迁移版本」当判据**：两个各自新建、各自迁移过的库，
 * 结构完全相同，哈希也就相同——那样会把「两个隔离的库」误判成「共用一个库」。
 * 实测确认：两个全新 PGlite 库指纹一致。
 *
 * 所以判据用**实例自带的随机标识**：`pg_control_system().system_identifier`。
 * 它是 initdb 时生成、随后固定的 64 位随机数，两个独立初始化的库必然不同
 * （实测两个 PGlite 库分别是 7701584404602486826 / 7701584413491429418）。
 * 注意 Neon **同一实例**的不同分支共享这个值——所以它只用来排除「独立实例」，
 * 判定「同实例不同分支」要靠行数这类内容差异；两者一起看。
 *
 * 只读，不写任何东西。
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
      const res = await Promise.race([
        db.execute(q),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("库探活超时")), timeoutMs)),
      ]);
      return ((res as { rows?: Record<string, unknown>[] }).rows?.[0] ?? {}) as Record<string, unknown>;
    };

    // system_identifier 在某些托管 PG（或权限不足时）取不到——取不到就退化为空，
    // 那时指纹只反映内容，判据会弱一档，所以单独回一个 `sysid: false` 让读者知道。
    let sysid = "";
    try {
      const r = await run(sql`select system_identifier::text as v from pg_control_system()`);
      sysid = String(r["v"] ?? "");
    } catch {
      sysid = "";
    }

    const ident = await run(sql`
      select current_database() as db_name,
             coalesce(inet_server_addr()::text, 'local') as addr,
             (select count(*) from app_user) as users,
             (select count(*) from save) as saves,
             (select count(*) from event_log) as events`);

    const fingerprint = createHash("sha256")
      .update(
        [
          sysid,
          String(ident["db_name"] ?? ""),
          String(ident["addr"] ?? ""),
          String(ident["users"] ?? 0),
          String(ident["saves"] ?? 0),
          String(ident["events"] ?? 0),
        ].join("|"),
      )
      .digest("hex")
      .slice(0, 12);

    return {
      probed: true,
      reachable: true,
      ms: Date.now() - started,
      // 判据：两个部署的 fingerprint 相同 = 同一个库（含「同实例不同分支且内容一样」这种极端）
      fingerprint,
      /** system_identifier 是否取到；false 时指纹只能靠内容区分，判据弱一档 */
      hasSysid: sysid.length > 0,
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
      ...(dbProbe ? { dbProbe } : {}),
    },
    { headers: { "cache-control": "no-store" } },
  );
}
