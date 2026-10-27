import { redirect } from "next/navigation";

import { getCurrentUser } from "@/auth/current-user";
import { isAuthDisabled } from "@/auth/env";
import { safeNextPath } from "@/auth/redirect";

import { LoginForm } from "./login-form";

export const metadata = { title: "入朝 · X朝" };

export default async function LoginPage({
  searchParams,
}: {
  // Next 16：searchParams 是 Promise
  searchParams: Promise<{ next?: string }>;
}) {
  const user = await getCurrentUser();
  const params = await searchParams;
  const next = safeNextPath(params.next);

  // 已登录就别再停在登录页
  if (user) redirect(next);

  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center px-6 py-16">
      <header className="border-b border-[var(--color-gold)]/40 pb-6">
        <p className="text-sm tracking-[0.4em] text-[var(--color-ink-soft)]">嘉靖</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-[0.2em]">X朝</h1>
        <p className="mt-3 text-sm leading-6 text-[var(--color-ink-soft)]">
          此站只有一人可入。请输口令。
        </p>
      </header>

      <LoginForm next={next} authDisabled={isAuthDisabled()} />
    </main>
  );
}
