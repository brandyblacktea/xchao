import { cookies } from "next/headers";
import { redirect } from "next/navigation";

import { isAuthDisabled, resolveSessionSecret } from "./env";
import { SESSION_COOKIE, verifySession } from "./session";
import { DEFAULT_USER_EMAIL, DEFAULT_USER_ID, DEFAULT_USER_NAME } from "./user";

/**
 * 当前用户。
 *
 * 单用户模式（SPEC §1.2）：现阶段不做注册登录，永远是同一个人。
 * **日后要隔离账号时，只改这个文件**——业务代码一律按 `user.id` 过滤，不动。
 */

export { DEFAULT_USER_EMAIL, DEFAULT_USER_ID, DEFAULT_USER_NAME };

export type CurrentUser = {
  id: string;
  email: string;
  displayName: string;
  role: "admin";
};

function defaultUser(): CurrentUser {
  return {
    id: DEFAULT_USER_ID,
    email: DEFAULT_USER_EMAIL,
    displayName: DEFAULT_USER_NAME,
    // 现阶段「登录即管理员」（SPEC §5.8）
    role: "admin",
  };
}

export async function getCurrentUser(): Promise<CurrentUser | null> {
  // 本地开发且未设口令：不拦截
  if (isAuthDisabled()) return defaultUser();

  const secret = resolveSessionSecret();
  if (!secret) return null;

  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  const session = verifySession(token, secret, Date.now());
  if (!session) return null;

  return { ...defaultUser(), id: session.uid };
}

/** 页面用：未登录直接跳登录页（带上回跳地址）。 */
export async function requireUser(nextPath?: string): Promise<CurrentUser> {
  const user = await getCurrentUser();
  if (user) return user;

  const next = nextPath ? `?next=${encodeURIComponent(nextPath)}` : "";
  redirect(`/login${next}`);
}
