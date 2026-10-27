"use server";

import { redirect } from "next/navigation";

import { clearSessionCookie, setSessionCookie } from "@/auth/cookie";
import { DEFAULT_USER_ID } from "@/auth/current-user";
import { getAppPassword, isAuthDisabled, resolveSessionSecret } from "@/auth/env";
import { comparePassword } from "@/auth/password";
import { safeNextPath } from "@/auth/redirect";

export type LoginState = { error?: string };

/**
 * 口令登录。成功后签发签名 cookie 并跳回原地址（地址经白名单校验）。
 * 口令只有站主知道，所以「登录后点一遍」的验收只能站主做（SPEC §5.8）。
 */
export async function login(_prev: LoginState, formData: FormData): Promise<LoginState> {
  const next = safeNextPath(formData.get("next") as string | null);

  if (isAuthDisabled()) redirect(next);

  const password = String(formData.get("password") ?? "");
  if (!comparePassword(password, getAppPassword())) {
    // 不区分「口令为空」与「口令错」，也不做次数提示，避免给出额外信息
    return { error: "口令不对。" };
  }

  const secret = resolveSessionSecret();
  if (!secret) {
    return { error: "站点未配置 APP_SECRET，无法签发会话。请联系站主。" };
  }

  await setSessionCookie(DEFAULT_USER_ID, secret);
  redirect(next);
}

export async function logout(): Promise<void> {
  await clearSessionCookie();
  redirect("/login");
}
