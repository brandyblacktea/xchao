import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

const dbMock = vi.hoisted(() => ({
  execute: vi.fn(),
}));

vi.mock("@/db", () => ({
  getDb: () => ({ execute: dbMock.execute }),
}));

import { GET as healthGet } from "@/app/api/health/route";
import { signSession } from "@/auth/session";
import {
  CliInputError,
  decide,
  parseCliArgs,
  resolveTargetAuth,
} from "../scripts/check-preview-db.mjs";

const execFileAsync = promisify(execFile);

/**
 * 预览库隔离的判定与安全运维 CLI 回归（含 N1 生产深探活鉴权闭环）。
 *
 * 判定逻辑只有一份（`scripts/check-preview-db.mjs`，零依赖、可直接 `node` 跑），
 * 这里同时验证：
 * 1. `decide()` 纯判定的全部 Fail-Closed 边界；
 * 2. 参数与安全凭据解析（拒绝命令行明文、URL 凭据、混用来源）；
 * 3. 启动两个独立本机回环 HTTP 服务器接入真实候选 `/api/health` 路由并开启生产鉴权，
 *    用子进程真实执行 `node scripts/check-preview-db.mjs` 验证无凭据 401、错凭据、
 *    独立环境变量、凭据文件、登录会话 Cookie、isolated(退出0) 与 shared(退出1)，
 *    且输出绝对不含任何凭据原文。
 */

type DbProbe = {
  probed: boolean;
  reachable: boolean;
  fingerprint?: string;
  hasSysid?: boolean;
  users?: number;
  saves?: number;
  events?: number;
  reason?: string;
};

const ok = (fp: string, extra: Partial<DbProbe> = {}): DbProbe => ({
  probed: true,
  reachable: true,
  fingerprint: fp,
  hasSysid: true,
  users: 1,
  saves: 3,
  events: 9,
  ...extra,
});

describe("decide（库隔离纯判定）", () => {
  it("指纹不同 → 已隔离，可以测", () => {
    expect(decide(ok("aaaaaaaaaaaa"), ok("bbbbbbbbbbbb")).verdict).toBe("isolated");
  });

  it("指纹相同 → 共用一个库，禁止写入测试", () => {
    const v = decide(ok("same12345678"), ok("same12345678"));
    expect(v.verdict).toBe("shared");
    expect(v.message).toContain("禁止在预览上做任何写入测试");
  });

  it("任一侧没有 dbProbe → 判不了（不是通过）", () => {
    expect(decide(ok("a"), null).verdict).toBe("unknown");
    expect(decide(null, ok("b")).verdict).toBe("unknown");
    expect(decide(null, null).verdict).toBe("unknown");
  });

  it("探针连不上库 → 判不了", () => {
    const down: DbProbe = { probed: true, reachable: false, reason: "库探活超时" };
    const v = decide(ok("a"), down);
    expect(v.verdict).toBe("unknown");
    expect(v.message).toContain("库探活超时");
  });

  it("取不到稳定身份时即使指纹不同也不能放行", () => {
    const v = decide(ok("a", { hasSysid: false }), ok("b", { hasSysid: true }));
    expect(v.verdict).toBe("unknown");
    expect(v.message).toContain("禁止预览写入");
  });

  it("未执行探测不能仅凭伪指纹放行", () => {
    expect(decide(ok("a", { probed: false }), ok("b")).verdict).toBe("unknown");
  });

  it("空指纹不会被当成「不同」（fail open 就是漏洞）", () => {
    expect(decide(ok("", { fingerprint: "" }), ok("b")).verdict).not.toBe("isolated");
    expect(decide(ok("a"), ok("", { fingerprint: "" })).verdict).not.toBe("isolated");
    expect(decide(ok("", { fingerprint: "" }), ok("", { fingerprint: "" })).verdict).not.toBe("isolated");
  });
});

describe("N1：check-preview-db 安全参数与独立目标凭据解析", () => {
  it("拒绝所有明文凭据命令行开关与 URL 内嵌凭据", () => {
    for (const flag of ["--token", "--prod-token", "--preview-token", "--cookie", "--prod-cookie", "--preview-cookie"]) {
      expect(() => parseCliArgs(["--prod", "http://127.0.0.1:1", "--preview", "http://127.0.0.1:2", flag, "secret"]))
        .toThrow(CliInputError);
      expect(() => parseCliArgs(["--prod", "http://127.0.0.1:1", "--preview", "http://127.0.0.1:2", `${flag}=secret`]))
        .toThrow(CliInputError);
    }
    expect(() => parseCliArgs(["--prod", "http://user:pass@127.0.0.1:1", "--preview", "http://127.0.0.1:2"]))
      .toThrow(CliInputError);
    expect(() => parseCliArgs(["--prod", "http://127.0.0.1:1", "--preview", "http://127.0.0.1:2", "--prod-token-env", "not-an-env"]))
      .toThrow(CliInputError);
  });

  it("独立环境变量与显式空环境变量/混用来源均按 Fail-Closed 校验", () => {
    const prodSpec = { tokenEnv: null, tokenFile: null, cookieEnv: null, cookieFile: null };
    const tProd = `tp-${Math.random().toString(36).slice(2)}`;
    const tPrev = `tv-${Math.random().toString(36).slice(2)}`;

    const a = resolveTargetAuth("prod", prodSpec, {
      XCHAO_PROD_PROBE_TOKEN: tProd,
      XCHAO_PREVIEW_PROBE_TOKEN: tPrev,
    });
    const b = resolveTargetAuth("preview", prodSpec, {
      XCHAO_PROD_PROBE_TOKEN: tProd,
      XCHAO_PREVIEW_PROBE_TOKEN: tPrev,
    });
    expect(a.mode).toBe("bearer");
    expect(a.headers.authorization).toBe(`Bearer ${tProd}`);
    expect(b.mode).toBe("bearer");
    expect(b.headers.authorization).toBe(`Bearer ${tPrev}`);

    // 显式指定变量但未设置时必须报错，不能静默退回无凭据
    expect(() => resolveTargetAuth("prod", { ...prodSpec, tokenEnv: "MISSING_VAR" }, {})).toThrow(CliInputError);
    // 同目标混用默认 token 与 cookie 必须报错
    expect(() => resolveTargetAuth("prod", prodSpec, {
      XCHAO_PROD_PROBE_TOKEN: tProd,
      XCHAO_PROD_PROBE_COOKIE: "sess",
    })).toThrow(CliInputError);
  });
});

interface ProtectedTarget {
  url: string;
  hits: () => number;
  dbQueries: () => number;
  close: () => Promise<void>;
}

/**
 * 起一个真实本机回环 HTTP 服务，内部直接调用候选 `GET /api/health` 路由处理器，
 * 在生产态鉴权下按各自的独立临时凭据与独立库指纹响应请求。
 */
async function startProtectedHealthTarget(cfg: {
  probeToken: string;
  appSecret: string;
  sysid: string;
  dbName: string;
}): Promise<ProtectedTarget> {
  let requestHits = 0;
  let queryCount = 0;
  // 串行化 env stub，避免两个目标同时并发改写进程内 process.env
  let chain = Promise.resolve();

  const server = http.createServer((req, res) => {
    requestHits += 1;
    const task = chain.then(async () => {
      const envMap = process.env as Record<string, string | undefined>;
      const prevEnv = {
        NODE_ENV: envMap.NODE_ENV,
        APP_PASSWORD: envMap.APP_PASSWORD,
        APP_SECRET: envMap.APP_SECRET,
        DATABASE_URL: envMap.DATABASE_URL,
        HEALTH_PROBE_TOKEN: envMap.HEALTH_PROBE_TOKEN,
        CRON_SECRET: envMap.CRON_SECRET,
      };
      try {
        envMap.NODE_ENV = "production";
        envMap.APP_PASSWORD = "prod-gate-password";
        envMap.APP_SECRET = cfg.appSecret;
        envMap.DATABASE_URL = "postgres://127.0.0.1:5432/isolated";
        envMap.HEALTH_PROBE_TOKEN = cfg.probeToken;
        delete envMap.CRON_SECRET;

        dbMock.execute.mockReset();
        dbMock.execute
          .mockImplementationOnce(async () => {
            queryCount += 1;
            return [{ v: cfg.sysid }];
          })
          .mockImplementationOnce(async () => {
            queryCount += 1;
            return [{ db_name: cfg.dbName, users: 1, saves: 2, events: 3 }];
          });

        const headers = new Headers();
        if (req.headers.authorization) headers.set("authorization", req.headers.authorization);
        if (req.headers.cookie) headers.set("cookie", req.headers.cookie);

        const webReq = new Request(`http://127.0.0.1${req.url ?? "/api/health"}`, {
          method: req.method ?? "GET",
          headers,
        });
        const webRes = await healthGet(webReq);
        const body = await webRes.text();
        res.writeHead(webRes.status, {
          "content-type": webRes.headers.get("content-type") ?? "application/json; charset=utf-8",
        });
        res.end(body);
      } finally {
        for (const [k, v] of Object.entries(prevEnv)) {
          if (v === undefined) delete envMap[k];
          else envMap[k] = v;
        }
      }
    });
    chain = task.catch(() => undefined);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("受保护回环探活服务未监听端口");
  return {
    url: `http://127.0.0.1:${address.port}`,
    hits: () => requestHits,
    dbQueries: () => queryCount,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

async function runCheckCli(
  args: string[],
  env: Record<string, string | undefined> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const scriptPath = path.resolve(process.cwd(), "scripts/check-preview-db.mjs");
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.XCHAO_PROD_PROBE_TOKEN;
  delete childEnv.XCHAO_PREVIEW_PROBE_TOKEN;
  delete childEnv.XCHAO_PROD_PROBE_COOKIE;
  delete childEnv.XCHAO_PREVIEW_PROBE_COOKIE;
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete childEnv[k];
    else childEnv[k] = v;
  }
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [scriptPath, ...args], {
      env: childEnv,
      timeout: 15_000,
    });
    return { code: 0, stdout, stderr };
  } catch (err: unknown) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

describe("N1：两个本机受保护真实 /api/health 目标的 CLI 端到端回归", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    dbMock.execute.mockReset();
    for (const fn of cleanups.splice(0)) await fn();
  });

  it("无凭据返回 401 退出 1 且零连库；独立环境变量与凭据文件在保护态下产出真实 isolated/shared 判定且输出不含凭据", async () => {
    const prodToken = `ptok-${Math.random().toString(36).slice(2)}-${Date.now()}`;
    const previewToken = `vtok-${Math.random().toString(36).slice(2)}-${Date.now()}`;
    const prodSecret = `psec-${Math.random().toString(36).slice(2)}`;
    const previewSecret = `vsec-${Math.random().toString(36).slice(2)}`;

    const prod = await startProtectedHealthTarget({
      probeToken: prodToken,
      appSecret: prodSecret,
      sysid: "7000000000000001111",
      dbName: "prod_db",
    });
    cleanups.push(() => prod.close());

    const previewIso = await startProtectedHealthTarget({
      probeToken: previewToken,
      appSecret: previewSecret,
      sysid: "7000000000000002222",
      dbName: "preview_db",
    });
    cleanups.push(() => previewIso.close());

    const previewSame = await startProtectedHealthTarget({
      probeToken: previewToken,
      appSecret: previewSecret,
      sysid: "7000000000000001111",
      dbName: "prod_db",
    });
    cleanups.push(() => previewSame.close());

    // 1. 禁止明文参数 → 退出码 2，零请求发出
    const plainReject = await runCheckCli(["--prod", prod.url, "--preview", previewIso.url, "--prod-token", prodToken]);
    expect(plainReject.code).toBe(2);
    expect(prod.hits()).toBe(0);
    expect(previewIso.hits()).toBe(0);

    // 2. 无凭据调用 → 两侧真实 401、零连库、结论 unknown、退出码 1
    const noAuth = await runCheckCli(["--prod", prod.url, "--preview", previewIso.url]);
    expect(noAuth.code).toBe(1);
    expect(noAuth.stdout).toContain("HTTP 401");
    expect(noAuth.stdout).toContain("结论：unknown");
    expect(prod.dbQueries()).toBe(0);
    expect(previewIso.dbQueries()).toBe(0);

    // 3. 单侧错凭据 → 退出码 1、unknown
    const badOne = await runCheckCli(["--prod", prod.url, "--preview", previewIso.url], {
      XCHAO_PROD_PROBE_TOKEN: prodToken,
      XCHAO_PREVIEW_PROBE_TOKEN: `wrong-${Math.random().toString(36).slice(2)}`,
    });
    expect(badOne.code).toBe(1);
    expect(badOne.stdout).toContain("HTTP 401");
    expect(badOne.stdout).toContain("结论：unknown");

    // 4. 两侧各自独立环境变量凭据 + 不同库指纹 → HTTP 200、isolated、退出码 0，且绝不泄露令牌原文
    const isolatedByEnv = await runCheckCli(["--prod", prod.url, "--preview", previewIso.url], {
      XCHAO_PROD_PROBE_TOKEN: prodToken,
      XCHAO_PREVIEW_PROBE_TOKEN: previewToken,
    });
    expect(isolatedByEnv.code).toBe(0);
    expect(isolatedByEnv.stdout).toContain("auth=bearer");
    expect(isolatedByEnv.stdout).toContain("结论：isolated");
    expect(isolatedByEnv.stdout + isolatedByEnv.stderr).not.toContain(prodToken);
    expect(isolatedByEnv.stdout + isolatedByEnv.stderr).not.toContain(previewToken);
    expect(prod.dbQueries()).toBeGreaterThan(0);
    expect(previewIso.dbQueries()).toBeGreaterThan(0);

    // 5. 两侧独立凭据文件（一侧 Bearer 文件、一侧已登录会话 Cookie 文件）→ 不同指纹 isolated(0)，同指纹 shared(1)
    const dir = mkdtempSync(path.join(tmpdir(), "xchao-n1-secrets-"));
    try {
      const prodFile = path.join(dir, "prod.tok");
      const previewCookieFile = path.join(dir, "preview.cookie");
      const previewSession = signSession(
        { uid: "00000000-0000-0000-0000-000000000001", exp: Date.now() + 60_000 },
        previewSecret,
      );
      writeFileSync(prodFile, `${prodToken}\n`, { mode: 0o600 });
      writeFileSync(previewCookieFile, `${previewSession}\n`, { mode: 0o600 });

      const isolatedByFile = await runCheckCli([
        "--prod", prod.url, "--prod-token-file", prodFile,
        "--preview", previewIso.url, "--preview-cookie-file", previewCookieFile,
      ]);
      expect(isolatedByFile.code).toBe(0);
      expect(isolatedByFile.stdout).toContain("auth=bearer, source=file");
      expect(isolatedByFile.stdout).toContain("auth=cookie, source=file");
      expect(isolatedByFile.stdout).toContain("结论：isolated");
      expect(isolatedByFile.stdout + isolatedByFile.stderr).not.toContain(prodToken);
      expect(isolatedByFile.stdout + isolatedByFile.stderr).not.toContain(previewSession);

      const sharedByFile = await runCheckCli([
        "--prod", prod.url, "--prod-token-file", prodFile,
        "--preview", previewSame.url, "--preview-cookie-file", previewCookieFile,
      ]);
      expect(sharedByFile.code).toBe(1);
      expect(sharedByFile.stdout).toContain("结论：shared");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
