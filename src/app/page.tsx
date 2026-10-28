import Link from "next/link";

import { requireUser } from "@/auth/current-user";
import { logout } from "@/app/login/actions";

import { latestSave } from "./court/[saveId]/data";

/**
 * 站点根：只有一个动作——进朝堂。
 *
 * 有档就直接进最近那一档（`/court/<id>`）；没档给「新开一朝」的入口。
 * 这一页替换了 W0 的空壳首页，不再显示环境自检表——那些是部署期的事，
 * 玩家不该看。（`ok: false` 那行「规则引擎：当前未接线」是常量，W1 之后已经不成立。）
 */

export const dynamic = "force-dynamic";

export default async function RootPage() {
  const user = await requireUser("/");
  const brief = await latestSave(user.id);

  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col justify-center px-6 py-16">
      <header className="border-b border-[var(--color-gold)]/40 pb-6">
        <p className="text-sm tracking-[0.4em] text-[var(--color-ink-soft)]">嘉靖</p>
        <h1 className="mt-2 text-4xl font-semibold tracking-[0.2em]">X朝</h1>
        <p className="mt-3 text-sm leading-6 text-[var(--color-ink-soft)]">
          回合制治国模拟。用自然语言下旨，规则引擎结算国势。
        </p>
      </header>

      <section className="mt-8 space-y-4">
        {brief ? (
          <>
            <p className="text-sm">
              当前在朝：<span className="font-medium">{brief.name}</span>
              <span className="ml-3 text-[var(--color-ink-soft)]">
                {brief.date || "新朝"} · 第 {brief.turn} 回合
              </span>
            </p>
            <Link
              href={`/court/${brief.id}`}
              className="inline-block border border-[var(--color-cinnabar)]/60 bg-[var(--color-cinnabar)]/90 px-5 py-2 text-[var(--color-paper)]"
            >
              入朝
            </Link>
          </>
        ) : (
          <>
            <p className="text-sm">还没有朝代。开一朝，从嘉靖元年正月上旬开始。</p>
            <Link
              href="/saves"
              className="inline-block border border-[var(--color-cinnabar)]/60 bg-[var(--color-cinnabar)]/90 px-5 py-2 text-[var(--color-paper)]"
            >
              新开一朝
            </Link>
          </>
        )}
      </section>

      <footer className="mt-10 flex items-center justify-between text-sm text-[var(--color-ink-soft)]">
        <span>当前身份：{user.displayName}</span>
        <form action={logout}>
          <button type="submit" className="hover:text-[var(--color-cinnabar)]">
            退出
          </button>
        </form>
      </footer>
    </main>
  );
}
