import Link from "next/link";
import { redirect } from "next/navigation";

import { requireUser } from "@/auth/current-user";

import { logout } from "@/app/login/actions";

import { EdictPanel } from "./edict-panel";
import { UndoButton } from "./undo-button";
import { CatchUpBanner } from "./catch-up-banner";
import { AdvanceModePanel } from "./advance-mode-panel";
import { loadCourt, type Tile } from "./data";

/**
 * 朝堂主界面（SPEC §4.2）：`/court/[saveId]`。
 *
 * 只显示真数据：读库里那份 world.json，**不跑引擎、不推进**。
 * （W0 那张空壳首页挂在根路径上，挂着两行过期文案——「骨架已就绪（W0）」与
 * 写死的「规则引擎：当前未接线」。根路径已改成单纯的入朝入口，那两行不再出现。）
 */

export const dynamic = "force-dynamic";

const TONE_CLASS: Record<Tile["tone"], string> = {
  normal: "text-[var(--color-ink)]",
  warn: "text-[var(--color-gold)]",
  danger: "text-[var(--color-cinnabar)]",
};

export default async function CourtPage({ params }: { params: Promise<{ saveId: string }> }) {
  const user = await requireUser("/");
  const { saveId } = await params;

  const court = await loadCourt(saveId, user.id);
  if (!court) redirect("/saves");

  const { tiles, pending, active, latestReport, auto, memorials } = court;

  return (
    <main className="mx-auto min-h-dvh max-w-6xl px-5 py-8">
      {/* 顶栏 */}
      <header className="flex flex-wrap items-baseline justify-between gap-3 border-b border-[var(--color-gold)]/40 pb-4">
        <div className="flex items-baseline gap-4">
          <h1 className="text-2xl font-semibold tracking-[0.2em]">X朝</h1>
          <span className="text-sm text-[var(--color-ink-soft)]">
            {court.save.date || "新朝"} · 第 {court.save.turn} 回合
          </span>
          <span className="text-sm text-[var(--color-ink-soft)]">
            自动推进：{auto?.on ? `开${auto.cadence ? `（${auto.cadence}）` : ""}` : "关"}
          </span>
        </div>
        <nav className="flex flex-wrap items-baseline gap-4 text-sm text-[var(--color-ink-soft)]">
          <Link href={`/court/${court.save.id}/characters`} className="hover:text-[var(--color-gold)]">
            宫府
          </Link>
          <Link href={`/court/${court.save.id}/annals`} className="hover:text-[var(--color-gold)]">
            起居注
          </Link>
          <Link href={`/court/${court.save.id}/memorials`} className="hover:text-[var(--color-gold)]">
            奏折{memorials.count > 0 ? `（${memorials.count}）` : ""}
          </Link>
          <Link href="/saves" className="hover:text-[var(--color-gold)]">
            存档
          </Link>
          <Link href="/settings/llm" className="hover:text-[var(--color-gold)]">
            模型设置
          </Link>
          <form action={logout}>
            <button type="submit" className="hover:text-[var(--color-cinnabar)]">
              退出
            </button>
          </form>
        </nav>
      </header>

      {/* 天时补算横幅（仅在 canCatchUp 且 pendingSlots > 0 时展示） */}
      <CatchUpBanner saveId={court.save.id} />

      <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,13rem)_minmax(0,1fr)_minmax(0,16rem)]">
        {/* 左：国势要目 */}
        <section aria-label="国势要目">
          <h2 className="text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">国势要目</h2>
          <dl className="mt-3 divide-y divide-[var(--color-gold)]/20 border-y border-[var(--color-gold)]/20">
            {tiles.map((t) => (
              <div key={t.label} className="flex items-baseline justify-between gap-2 py-2">
                <dt className="text-sm text-[var(--color-ink-soft)]">{t.label}</dt>
                <dd className={`text-right text-sm tabular-nums ${TONE_CLASS[t.tone]}`}>
                  {t.value}
                  {t.note && <span className="ml-1 text-xs">{t.note}</span>}
                </dd>
              </div>
            ))}
          </dl>
        </section>

        {/* 中：旬报 + 下旨 */}
        <div className="space-y-6">
          <section aria-label="最新旬报">
            <h2 className="text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">本旬旬报</h2>
            {latestReport ? (
              <pre className="mt-3 whitespace-pre-wrap border-l-2 border-[var(--color-gold)]/60 pl-4 font-[inherit] text-[0.95rem] leading-7">
                {latestReport.text}
              </pre>
            ) : (
              <p className="mt-3 text-sm text-[var(--color-ink-soft)]">尚未下旨。写一句旨意，或从下方快捷入口开始。</p>
            )}
          </section>

          <div className="flex flex-wrap items-center gap-2">
            <UndoButton saveId={court.save.id} canForce={user.role === "admin"} />
          </div>
          <EdictPanel saveId={court.save.id} canForce={user.role === "admin"} />
        </div>

        {/* 右：待圣裁 + 在办 */}
        <aside className="space-y-6">
          <section aria-label="待圣裁">
            <h2 className="text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">
              待圣裁{pending.length > 0 && `（${pending.length}）`}
            </h2>
            {pending.length === 0 ? (
              <p className="mt-3 text-sm text-[var(--color-ink-soft)]">无</p>
            ) : (
              <ul className="mt-3 space-y-2">
                {pending.slice(0, 6).map((p) => (
                  <li key={p.id} className="text-sm">
                    <span className="text-[var(--color-ink-soft)]">{p.source}·</span> {p.title}
                  </li>
                ))}
              </ul>
            )}
            {pending.length > 0 && (
              <Link
                href={`/court/${court.save.id}/memorials?status=${encodeURIComponent("待圣裁")}`}
                className="mt-2 inline-block text-xs text-[var(--color-gold)] hover:underline"
              >
                查看待圣裁奏折（只读）→
              </Link>
            )}
          </section>

          <section aria-label="奏折">
            <h2 className="text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">奏折</h2>
            <div className="mt-3 space-y-1 text-sm">
              <p>在办 {memorials.count} 件</p>
              {memorials.pendingCount > 0 && <p>其中待圣裁 {memorials.pendingCount} 件</p>}
              {memorials.queuedCount > 0 && (
                <p className="text-xs text-[var(--color-ink-soft)]">
                  顺延待入 {memorials.queuedCount} 条（未立案，不计入奏折数）
                </p>
              )}
              <Link
                href={`/court/${court.save.id}/memorials`}
                className="mt-2 inline-block text-[var(--color-gold)] hover:underline"
              >
                打开奏折箱（只读）→
              </Link>
            </div>
          </section>

          <section aria-label="在办事项">
            <h2 className="text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">
              在办{active.length > 0 && `（${active.length}）`}
            </h2>
            {active.length === 0 ? (
              <p className="mt-3 text-sm text-[var(--color-ink-soft)]">无</p>
            ) : (
              <ul className="mt-3 space-y-1.5 text-sm">
                {active.slice(0, 10).map((a) => (
                  <li key={a.id} className="flex items-baseline justify-between gap-2">
                    <span className="truncate">
                      <span className="text-[var(--color-ink-soft)]">{a.id}</span> {a.title}
                    </span>
                    <span className="shrink-0 tabular-nums text-[var(--color-ink-soft)]">
                      {a.progress}%{typeof a.left === "number" ? ` 余${a.left}旬` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* 推进方式设置 */}
          <AdvanceModePanel saveId={court.save.id} />
        </aside>
      </div>
    </main>
  );
}
