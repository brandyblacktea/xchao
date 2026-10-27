import { describe, expect, it } from "vitest";

import { signSession, verifySession } from "@/auth/session";

const SECRET = "测试用密钥-足够长-不用于线上";
const NOW = 1_700_000_000_000;

describe("验签会话令牌", () => {
  it("有效令牌返回 uid 与 exp", () => {
    const token = signSession({ uid: "u1", exp: NOW + 60_000 }, SECRET);
    expect(verifySession(token, SECRET, NOW)).toEqual({ uid: "u1", exp: NOW + 60_000 });
  });

  it("恰好到期即失效（exp 不是大于当前时刻就不认）", () => {
    const token = signSession({ uid: "u1", exp: NOW }, SECRET);
    expect(verifySession(token, SECRET, NOW)).toBeNull();
  });

  it("过期令牌不认", () => {
    const token = signSession({ uid: "u1", exp: NOW - 1 }, SECRET);
    expect(verifySession(token, SECRET, NOW)).toBeNull();
  });

  it("换密钥验不过", () => {
    const token = signSession({ uid: "u1", exp: NOW + 60_000 }, SECRET);
    expect(verifySession(token, "别的密钥", NOW)).toBeNull();
  });

  it("改载荷（想把 uid 换成别人）验不过", () => {
    const token = signSession({ uid: "u1", exp: NOW + 60_000 }, SECRET);
    const [, signature] = token.split(".");
    const forgedPayload = Buffer.from(
      JSON.stringify({ uid: "admin", exp: NOW + 60_000 }),
      "utf8",
    ).toString("base64url");
    expect(verifySession(`${forgedPayload}.${signature}`, SECRET, NOW)).toBeNull();
  });

  it("改签名验不过", () => {
    const token = signSession({ uid: "u1", exp: NOW + 60_000 }, SECRET);
    const [payloadPart] = token.split(".");
    expect(verifySession(`${payloadPart}.AAAA`, SECRET, NOW)).toBeNull();
  });

  it("空令牌、畸形令牌、缺密钥一律不认", () => {
    expect(verifySession(undefined, SECRET, NOW)).toBeNull();
    expect(verifySession("", SECRET, NOW)).toBeNull();
    expect(verifySession("没有点号", SECRET, NOW)).toBeNull();
    expect(verifySession("a.b.c", SECRET, NOW)).toBeNull();
    const token = signSession({ uid: "u1", exp: NOW + 60_000 }, SECRET);
    expect(verifySession(token, "", NOW)).toBeNull();
  });

  it("签名段不是合法 base64url 时不抛错，只返回 null", () => {
    const token = signSession({ uid: "u1", exp: NOW + 60_000 }, SECRET);
    const [payloadPart] = token.split(".");
    expect(() => verifySession(`${payloadPart}.@@@@`, SECRET, NOW)).not.toThrow();
    expect(verifySession(`${payloadPart}.@@@@`, SECRET, NOW)).toBeNull();
  });
});
