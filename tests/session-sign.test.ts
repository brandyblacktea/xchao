import { describe, expect, it } from "vitest";

import { signSession } from "@/auth/session";

const SECRET = "测试用密钥-足够长-不用于线上";
const NOW = 1_700_000_000_000;

describe("签发会话令牌", () => {
  it("令牌是「载荷.签名」两段", () => {
    const token = signSession({ uid: "u1", exp: NOW + 1000 }, SECRET);
    expect(token.split(".")).toHaveLength(2);
  });

  it("载荷可解出 uid 与 exp", () => {
    const token = signSession({ uid: "u1", exp: NOW + 1000 }, SECRET);
    const payloadPart = token.split(".")[0] ?? "";
    const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
    expect(payload).toEqual({ uid: "u1", exp: NOW + 1000 });
  });

  it("同一载荷同一密钥，结果稳定（不掺随机数，便于复现）", () => {
    const a = signSession({ uid: "u1", exp: NOW }, SECRET);
    const b = signSession({ uid: "u1", exp: NOW }, SECRET);
    expect(a).toBe(b);
  });

  it("换密钥则签名不同", () => {
    const a = signSession({ uid: "u1", exp: NOW }, SECRET);
    const b = signSession({ uid: "u1", exp: NOW }, "另一个密钥");
    expect(a).not.toBe(b);
  });

  it("换用户则签名不同", () => {
    const a = signSession({ uid: "u1", exp: NOW }, SECRET);
    const b = signSession({ uid: "u2", exp: NOW }, SECRET);
    expect(a).not.toBe(b);
  });

  it("没有密钥或没有用户 id 时拒绝签发", () => {
    expect(() => signSession({ uid: "u1", exp: NOW }, "")).toThrow();
    expect(() => signSession({ uid: "", exp: NOW }, SECRET)).toThrow();
  });
});
