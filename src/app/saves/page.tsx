import Link from "next/link";

import { requireUser } from "@/auth/current-user";

import { SaveList } from "./save-list";

/** 存档与回滚（SPEC §4.10）。回滚/快照列表是 W4 的事，这里先给「我的朝代」与开档。 */
export const dynamic = "force-dynamic";

export default async function SavesPage() {
  // 导入恢复记录按用户隔离（审阅 R17-6）：把当前用户 id 交给客户端，
  // 不新增任何跨用户可见的接口。
  const user = await requireUser("/saves");

  return (
    <main className="mx-auto min-h-dvh max-w-2xl px-5 py-8">
      <header className="flex flex-wrap items-baseline justify-between gap-3 border-b border-[var(--color-gold)]/40 pb-4">
        <h1 className="text-xl font-semibold tracking-[0.2em]">存档</h1>
        <nav className="flex gap-4 text-sm text-[var(--color-ink-soft)]">
          <Link href="/" className="hover:text-[var(--color-gold)]">
            回朝堂
          </Link>
        </nav>
      </header>
      <div className="mt-6">
        <SaveList userId={user.id} />
      </div>
    </main>
  );
}
