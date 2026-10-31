import Link from "next/link";

import { requireUser } from "@/auth/current-user";

import { LlmSettings } from "./settings-form";

/**
 * 模型设置页（SPEC §5.7、§4.11）。
 *
 * 服务端只负责鉴权与外壳；表单是客户端组件（要连探测）。key 永不到这一层以外的浏览器代码。
 */
export const dynamic = "force-dynamic";

export default async function LlmSettingsPage() {
  await requireUser("/settings/llm");

  return (
    <main className="mx-auto min-h-dvh max-w-3xl px-5 py-8">
      <header className="flex flex-wrap items-baseline justify-between gap-3 border-b border-[var(--color-gold)]/40 pb-4">
        <h1 className="text-xl font-semibold tracking-[0.2em]">模型设置</h1>
        <nav className="flex flex-wrap gap-4 text-sm text-[var(--color-ink-soft)]">
          <Link href="/settings/chat" className="hover:text-[var(--color-gold)]">
            对话设置
          </Link>
          <Link href="/" className="hover:text-[var(--color-gold)]">
            回朝堂
          </Link>
        </nav>
      </header>
      <p className="mt-4 text-sm leading-6 text-[var(--color-ink-soft)]">
        玩家自带 key。key 只存在服务端、只以密文入库，保存后前端只能看到末四位。
        没配模型也能下旨：本地正则快路径 + 手填结构 + 模板旬报。
      </p>
      <div className="mt-6">
        <LlmSettings />
      </div>
    </main>
  );
}
