import { requireUser } from "@/auth/current-user";
import { isAuthDisabled } from "@/auth/env";

import { logout } from "./login/actions";

/**
 * W0 的空壳首页：只证明「站起来了、口令挡住了、环境变量到位」。
 * 朝堂主界面在 W3 接（SPEC §4.2），这里刻意不放假的仪表盘数字。
 */

type Check = { label: string; ok: boolean; note: string };

function envChecks(): Check[] {
  const hasPassword = (process.env.APP_PASSWORD ?? "").length > 0;
  const hasSecret = (process.env.APP_SECRET ?? "").length > 0;
  const hasDb = (process.env.DATABASE_URL ?? "").length > 0;

  return [
    {
      label: "访问口令",
      ok: hasPassword,
      note: hasPassword ? "已设置" : isAuthDisabled() ? "本地开发未设，不拦截" : "未设置",
    },
    {
      label: "会话密钥",
      ok: hasSecret,
      note: hasSecret ? "已设置" : "本地用开发密钥，线上必须设置",
    },
    {
      label: "数据库",
      ok: hasDb,
      note: hasDb ? "已配置连接串" : "本地走 PGlite（npm run db:local）",
    },
    {
      label: "规则引擎",
      ok: false,
      note: "W1 接入 Python 函数，当前未接线",
    },
  ];
}

// 首页依赖会话 cookie，必须每次请求现算：否则构建期会被预渲染成静态页，
// 部署后改口令、换会话都不生效。
export const dynamic = "force-dynamic";

export default async function HomePage() {
  const user = await requireUser("/");
  const checks = envChecks();

  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col justify-center px-6 py-16">
      <header className="border-b border-[var(--color-gold)]/40 pb-6">
        <p className="text-sm tracking-[0.4em] text-[var(--color-ink-soft)]">嘉靖</p>
        <h1 className="mt-2 text-4xl font-semibold tracking-[0.2em]">X朝</h1>
        <p className="mt-3 text-sm leading-6 text-[var(--color-ink-soft)]">
          回合制治国模拟。骨架已就绪（W0），朝堂、下旨与奏章箱分别在 W3、W4 接入。
        </p>
      </header>

      <section className="mt-8">
        <h2 className="text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">环境自检</h2>
        <ul className="mt-3 divide-y divide-[var(--color-gold)]/25 border-y border-[var(--color-gold)]/25">
          {checks.map((check) => (
            <li key={check.label} className="flex items-baseline justify-between gap-4 py-2.5">
              <span className="text-base">{check.label}</span>
              <span className="flex items-baseline gap-3 text-sm text-[var(--color-ink-soft)]">
                <span>{check.note}</span>
                <span
                  className={
                    check.ok ? "text-[var(--color-gold)]" : "text-[var(--color-ink-soft)]/70"
                  }
                  aria-label={check.ok ? "就绪" : "未就绪"}
                >
                  {check.ok ? "就绪" : "待接"}
                </span>
              </span>
            </li>
          ))}
        </ul>
      </section>

      <footer className="mt-10 flex items-center justify-between text-sm text-[var(--color-ink-soft)]">
        <span>当前身份：{user.displayName}</span>
        <form action={logout}>
          <button
            type="submit"
            className="rounded-sm border border-[var(--color-ink-soft)]/40 px-3 py-1 transition-colors hover:border-[var(--color-cinnabar)] hover:text-[var(--color-cinnabar)]"
          >
            退出
          </button>
        </form>
      </footer>
    </main>
  );
}
