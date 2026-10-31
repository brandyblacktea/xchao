import Link from "next/link";

import { requireUser } from "@/auth/current-user";

import { ChatSettingsForm } from "./settings-form";

/**
 * 对话设置页（SPEC §4.9「对话设置」）。
 *
 * 服务端只做鉴权与外壳；表单是客户端组件，负责读取/保存本账号的
 * 篇幅、记忆条数与用词档。三个设置都只影响对话，不改任何数值。
 */
export const dynamic = "force-dynamic";

export default async function ChatSettingsPage() {
  await requireUser("/settings/chat");

  return (
    <main className="mx-auto min-h-dvh max-w-3xl px-5 py-8">
      <header className="flex flex-wrap items-baseline justify-between gap-3 border-b border-[var(--color-gold)]/40 pb-4">
        <h1 className="text-xl font-semibold tracking-[0.2em]">对话设置</h1>
        <nav className="flex flex-wrap gap-4 text-sm text-[var(--color-ink-soft)]">
          <Link href="/settings/llm" className="hover:text-[var(--color-gold)]">
            模型设置
          </Link>
          <Link href="/" className="hover:text-[var(--color-gold)]">
            回朝堂
          </Link>
        </nav>
      </header>
      <p className="mt-4 text-sm leading-6 text-[var(--color-ink-soft)]">
        这些设置对本账号的所有存档生效，单聊与会议都按它走；只影响对话的篇幅与风格，
        不改忠诚、好感、派系、职权或引擎判定，也不推进回合。改动从下一句对话起生效。
      </p>
      <div className="mt-6">
        <ChatSettingsForm />
      </div>
    </main>
  );
}
