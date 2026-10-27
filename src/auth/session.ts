import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * 会话令牌的签发与验签（纯函数，不读环境变量、不碰 next/headers，便于单测）。
 *
 * 令牌形状：`base64url(JSON 载荷).base64url(HMAC-SHA256(载荷, 密钥))`
 * 载荷：`{ uid: 用户 id, exp: 过期时刻（毫秒） }`
 *
 * 为什么不用 JWT 库：这里只需要「不可伪造 + 会过期」两件事，自己算 HMAC 少一个依赖，
 * 也避免 JWT 库默认算法协商带来的坑（alg=none 之类）。
 */

export const SESSION_COOKIE = "xchao_session";

/** 会话有效期：30 天。单人游戏，不需要短会话。 */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type SessionPayload = {
  /** 用户 id（单用户模式下是固定值，日后账号隔离时换成真实用户） */
  uid: string;
  /** 过期时刻，毫秒时间戳 */
  exp: number;
};

function toBase64Url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function hmac(payloadPart: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(payloadPart).digest();
}

/** 签发会话令牌。`exp` 由调用方给定，便于测试与「续期」逻辑复用。 */
export function signSession(payload: SessionPayload, secret: string): string {
  if (!secret) throw new Error("签发会话需要密钥");
  if (!payload.uid) throw new Error("签发会话需要用户 id");
  const payloadPart = toBase64Url(JSON.stringify({ uid: payload.uid, exp: payload.exp }));
  const signature = toBase64Url(hmac(payloadPart, secret));
  return `${payloadPart}.${signature}`;
}

/**
 * 验签并检查有效期。任何一处不合法一律返回 null（不区分「签名错」与「过期」，
 * 免得给探测者额外信息）。
 */
export function verifySession(token: string | undefined, secret: string, now: number): SessionPayload | null {
  if (!token || !secret) return null;

  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payloadPart, signaturePart] = parts;
  if (!payloadPart || !signaturePart) return null;

  let given: Buffer;
  try {
    given = Buffer.from(signaturePart, "base64url");
  } catch {
    return null;
  }

  const expected = hmac(payloadPart, secret);
  // 长度不等时 timingSafeEqual 会抛错，先挡掉
  if (given.length !== expected.length) return null;
  if (!timingSafeEqual(given, expected)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
  } catch {
    return null;
  }

  if (typeof parsed !== "object" || parsed === null) return null;
  const { uid, exp } = parsed as Record<string, unknown>;
  if (typeof uid !== "string" || uid.length === 0) return null;
  if (typeof exp !== "number" || !Number.isFinite(exp)) return null;
  if (exp <= now) return null;

  return { uid, exp };
}
