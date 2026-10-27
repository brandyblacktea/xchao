import { cookies } from "next/headers";

import { isProduction } from "./env";
import { SESSION_COOKIE, SESSION_TTL_MS, signSession } from "./session";

/**
 * 会话 cookie 的读写。刻意与 session.ts 分开：
 * 签发/验签是纯函数（可单测），这里只做 next/headers 的胶水。
 */

function cookieOptions(maxAgeMs: number) {
  return {
    httpOnly: true, // 前端脚本读不到
    sameSite: "lax" as const,
    secure: isProduction(),
    path: "/",
    maxAge: Math.floor(maxAgeMs / 1000),
  };
}

export async function setSessionCookie(uid: string, secret: string): Promise<void> {
  const exp = Date.now() + SESSION_TTL_MS;
  const token = signSession({ uid, exp }, secret);
  const store = await cookies();
  store.set(SESSION_COOKIE, token, cookieOptions(SESSION_TTL_MS));
}

export async function clearSessionCookie(): Promise<void> {
  const store = await cookies();
  store.set(SESSION_COOKIE, "", cookieOptions(0));
}
