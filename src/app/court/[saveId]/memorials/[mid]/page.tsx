import Link from "next/link";
import { notFound } from "next/navigation";

import { requireUser } from "@/auth/current-user";

import { loadMemorialDetail, MemorialReadError } from "@/lib/memorials/data";

/** 奏折详情（P1）：原样展示 world.active，不做准驳/转交/会议/写档。 */
export const dynamic = "force-dynamic";

function displayValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 1);
  } catch {
    return String(value);
  }
}

export default async function MemorialDetailPage({
  params,
}: {
  params: Promise<{ saveId: string; mid: string }>;
}) {
  const user = await requireUser("/");
  const { saveId, mid } = await params;

  let data;
  try {
    data = await loadMemorialDetail(saveId, user.id, mid);
  } catch (err) {
    if (err instanceof MemorialReadError && err.status === 404) notFound();
    throw err;
  }
  if (!data) notFound();

  const { save, memorial } = data;

  return (
    <main className="mx-auto min-h-dvh max-w-3xl px-4 py-6 sm:px-5 sm:py-8">
      <header className="flex flex-wrap items-baseline justify-between gap-3 border-b border-[var(--color-gold)]/40 pb-4">
        <div className="min-w-0">
          <h1 className="break-words text-xl font-semibold tracking-[0.15em] sm:text-2xl">
            {memorial.title || "（无题）"}
          </h1>
          <p className="mt-1 text-sm text-[var(--color-ink-soft)]">
            {save.date || "新朝"} · 第 {save.turn} 回合 · {memorial.id}
          </p>
        </div>
        <nav className="flex flex-wrap gap-4 text-sm text-[var(--color-ink-soft)]">
          <Link href={`/court/${saveId}/memorials`} className="hover:text-[var(--color-gold)]">
            回奏折
          </Link>
          <Link href={`/court/${saveId}`} className="hover:text-[var(--color-gold)]">
            回朝堂
          </Link>
        </nav>
      </header>

      <section className="mt-5 grid gap-3 border-y border-[var(--color-gold)]/20 py-4 text-sm sm:grid-cols-2">
        <div>
          <div className="text-[var(--color-ink-soft)]">状态</div>
          <div className="break-words">{memorial.stage || "状态不详"}</div>
        </div>
        <div>
          <div className="text-[var(--color-ink-soft)]">上奏人</div>
          <div className="break-words">{memorial.author || "不详"}</div>
        </div>
        <div>
          <div className="text-[var(--color-ink-soft)]">期限</div>
          <div>{typeof memorial.due === "number" ? `余 ${memorial.due} 旬` : "—"}</div>
        </div>
        <div>
          <div className="text-[var(--color-ink-soft)]">当前阶段起点</div>
          <div>{typeof memorial.stageSinceTurn === "number" ? `第 ${memorial.stageSinceTurn} 回合` : "不详"}</div>
        </div>
        {memorial.kind && (
          <div>
            <div className="text-[var(--color-ink-soft)]">类别</div>
            <div className="break-words">{memorial.kind}</div>
          </div>
        )}
        {memorial.tag && (
          <div>
            <div className="text-[var(--color-ink-soft)]">标记</div>
            <div className="break-words">{memorial.tag}</div>
          </div>
        )}
      </section>

      <section className="mt-6">
        <h2 className="text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">奏文</h2>
        <p className="mt-3 whitespace-pre-wrap break-words text-[0.95rem] leading-7">
          {memorial.text || "（空）"}
        </p>
      </section>

      <section className="mt-6">
        <h2 className="text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">拟办</h2>
        <pre className="mt-2 whitespace-pre-wrap break-words text-sm leading-6 text-[var(--color-ink-soft)]">
          {memorial.plan ?? "—"}
        </pre>
      </section>

      <section className="mt-6 grid gap-5 sm:grid-cols-2">
        <div>
          <h2 className="text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">票拟</h2>
          <pre className="mt-2 whitespace-pre-wrap break-words text-sm leading-6">{displayValue(memorial.piao)}</pre>
        </div>
        <div>
          <h2 className="text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">批红</h2>
          <pre className="mt-2 whitespace-pre-wrap break-words text-sm leading-6">{displayValue(memorial.pihong)}</pre>
        </div>
      </section>

      {memorial.merged.length > 0 && (
        <section className="mt-6">
          <h2 className="text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">并入条目</h2>
          <pre className="mt-2 whitespace-pre-wrap break-words text-sm leading-6">
            {displayValue(memorial.merged)}
          </pre>
        </section>
      )}

      <p className="mt-8 border-l-2 border-[var(--color-ink-soft)]/40 pl-3 text-xs leading-5 text-[var(--color-ink-soft)]">
        只读核对：准驳、转交、会议与历史回看将在后续切片接入；此处不推进时间、不修改存档。
      </p>
    </main>
  );
}
