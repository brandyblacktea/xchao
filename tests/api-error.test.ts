import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IdempotencyPending } from "@/engine-client/run";
import { OrgDataError } from "@/lib/org/schema";
import {
  failFromError,
  internalErrorMessage,
  isExposableError,
  PlayerFacingError,
} from "@/lib/api-error";

/**
 * 统一异常出口（SPEC §5.12：玩家 API key 永不回传浏览器）。
 *
 * 这组的核心是**反向断言**：数据库/Crypto 异常的 message 常带整条 SQL、参数、
 * 连接串口令甚至 API key 密文；这些内容一个都不许出现在响应体里。
 * 响应只留固定文案 + 随机编号；原始错误脱敏后写服务端日志，用编号对应。
 */

type Envelope = { ok: boolean; code: number; error?: string; data?: unknown };

describe("统一异常出口 failFromError", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    vi.unstubAllEnvs();
  });

  it("数据库异常：响应只给固定文案+编号，不出现 Failed query/params/密文/密钥", async () => {
    const cipher = "v1:AAAA.BBBB:CCCC:DDDD";
    // 运行时才拼成凭证形状：源码里不落一个静态密钥字面量，免得凭证扫描误报。
    const secret = ["sk", "live", "abcdefghijklmnop123456"].join("-");
    const dsnPassword = ["pg", "super", "secret"].join("-");
    const dsn = ["postgres", "://xchao:", dsnPassword, "@127.0.0.1:5432/xchao"].join("");
    const dbErr = new Error(
      `Failed query: insert into "provider" ("api_key_encrypted") values ($1)\n`
      + `params: ${cipher},${secret}\n${dsn}`,
    );

    const res = failFromError(dbErr, { code: 1, area: "POST /api/llm" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Envelope;

    expect(body.ok).toBe(false);
    expect(body.code).toBe(1);
    expect(body.error).toMatch(/^服务器内部错误（编号 [0-9a-f]{8}）$/);

    const raw = JSON.stringify(body);
    for (const leak of ["Failed query", "params:", "v1:", cipher, secret, dsnPassword]) {
      expect(raw, `响应体不得出现「${leak}」`).not.toContain(leak);
    }

    // 日志：带同一编号、内容经过脱敏（密钥/口令被抹成 ***）。
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const log = String(errorSpy.mock.calls[0]![0]);
    const id = body.error!.match(/[0-9a-f]{8}/)![0];
    expect(log).toContain(id);
    expect(log).toContain("[api-error][POST /api/llm]");
    expect(log).toContain("***");
    expect(log).not.toContain(secret);
    expect(log).not.toContain(dsnPassword);
  });

  it("已知业务错误原文透出，且不写内部错误日志", async () => {
    const err = new IdempotencyPending();
    expect(isExposableError(err)).toBe(true);

    const res = failFromError(err, { code: 3, status: 409, area: "POST /api/saves/:id/undo" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as Envelope;

    expect(body.ok).toBe(false);
    expect(body.code).toBe(3);
    expect(body.error).toBe(err.message);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("PlayerFacingError（显式校验）与 VersionConflict（name 白名单）原文透出", async () => {
    const friendly = new PlayerFacingError("旨意原文过长（上限 500 字）");
    const friendlyRes = failFromError(friendly, { code: 2, status: 400, area: "POST /api/saves/:id/edicts" });
    expect(friendlyRes.status).toBe(400);
    expect(((await friendlyRes.json()) as Envelope).error).toBe("旨意原文过长（上限 500 字）");

    const conflict = new Error("版本不匹配：库中 3，请求 2");
    conflict.name = "VersionConflict";
    expect(isExposableError(conflict)).toBe(true);
    const conflictRes = failFromError(conflict, { code: 409, status: 409, area: "POST /api/x" });
    expect(conflictRes.status).toBe(409);
    expect(((await conflictRes.json()) as Envelope).error).toBe("版本不匹配：库中 3，请求 2");

    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("非 Error 与未知 Error 一律固定文案，编号各不相同", async () => {
    const a = (await failFromError("raw sql: select 1", { code: 1, area: "A" })
      .json()) as Envelope;
    const b = (await failFromError(new Error("column \"x\" does not exist"), { code: 1, area: "B" })
      .json()) as Envelope;

    expect(a.error).toMatch(/^服务器内部错误（编号 [0-9a-f]{8}）$/);
    expect(b.error).toMatch(/^服务器内部错误（编号 [0-9a-f]{8}）$/);
    expect(a.error).not.toBe(b.error);
    expect(JSON.stringify(a)).not.toContain("raw sql");
    expect(JSON.stringify(b)).not.toContain("column");
  });

  it("OrgDataError 已设置稳定 name，白名单生效、原文透出", async () => {
    const err = new OrgDataError("组织扩展已损坏：岗位引用的 unitId 不存在");
    expect(err.name).toBe("OrgDataError");
    expect(isExposableError(err)).toBe(true);

    const res = failFromError(err, { code: 3, status: 409, area: "GET /api/saves/:id/organization" });
    const body = (await res.json()) as Envelope;
    expect(body.error).toBe("组织扩展已损坏：岗位引用的 unitId 不存在");
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("code/status 原样保留（固定文案不改变各路由原来的信封）", async () => {
    const res = failFromError(new Error("boom"), { code: 2, status: 400, area: "POST /api/x" });
    expect(res.status).toBe(400);
    const body = (await res.json()) as Envelope;
    expect(body.ok).toBe(false);
    expect(body.code).toBe(2);
    expect(body.error).toBe(internalErrorMessage(body.error!.match(/[0-9a-f]{8}/)![0]));
  });
});
