import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { requireUser } from "@/auth/current-user";

import { loadMemorialList, MemorialReadError } from "@/lib/memorials/data";

/** 奏折箱列表（P1）：只读 world 中的 active，不写档、不跑引擎。 */
export const dynamic = "force-dynamic";

const STAGES = ["待票拟", "待批红", "留中", "待圣裁"] as const;

function stageTone(stage: string): string {
  if (stage === "待圣裁") return "text-[var(--color-cinnabar)]";
  if (stage === "留中") return "text-[var(--color-gold)]";
  return "text-[var(--color-ink-soft)]";
}

export default async function MemorialsPage({
  params,
  searchParams,
}: {
  params: Promise<{ saveId: string }>;
  searchParams: Promise<{ status?: string | string[] }>;
}) {
  const user = await requireUser("/");
  const { saveId } = await params;
  const query = await searchParams;
  const status = typeof query.status === "string" ? query.status : null;

  let data;
  try {
    data = await loadMemorialList(saveId, user.id, status);
  } catch (err) {
    if (err instanceof MemorialReadError && err.status === 404) notFound();
    throw err;
  }
  if (!data) redirect("/saves");

  return (
    <main className="mx-auto min-h-dvh max-w-4xl px-4 py-6 sm:px-5 sm:py-8">
      <header className="flex flex-wrap items-baseline justify-between gap-3 border-b border-[var(--color-gold)]/40 pb-4">
        <div className="flex items-baseline gap-3">
          <h1 className="text-xl font-semibold tracking-[0.2em] sm:text-2xl">奏折</h1>
          <span className="text-sm text-[var(--color-ink-soft)]">
            {data.save.date || "新朝"} · 第 {data.save.turn} 回合
          </span>
        </div>
        <nav className="flex flex-wrap gap-4 text-sm text-[var(--color-ink-soft)]">
          <Link href={`/court/${saveId}`} className="hover:text-[var(--color-gold)]">
            回朝堂
          </Link>
        </nav>
      </header>

      <section className="mt-4 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm text-[var(--color-ink-soft)]">
        <span>在办 {data.count}</span>
        <span>待圣裁 {data.pendingCount}</span>
        {data.queuedCount > 0 && <span>顺延待入 {data.queuedCount}（未立案，不计入奏折数）</span>}
        <span className="text-xs">只读；准驳、转交与会议尚未接入</span>
      </section>

      <nav aria-label="按阶段筛选" className="mt-4 flex gap-2 overflow-x-auto pb-1 text-sm">
        <Link
          href={`/court/${saveId}/memorials`}
          className={`shrink-0 border px-3 py-1.5 ${
            !status
              ? "border-[var(--color-gold)] text-[var(--color-gold)]"
              : "border-[var(--color-ink-soft)]/30 text-[var(--color-ink-soft)]"
          }`}
        >
          全部
        </Link>
        {STAGES.map((stage) => (
          <Link
            key={stage}
            href={`/court/${saveId}/memorials?status=${encodeURIComponent(stage)}`}
            className={`shrink-0 border px-3 py-1.5 ${
              status === stage
                ? "border-[var(--color-gold)] text-[var(--color-gold)]"
                : "border-[var(--color-ink-soft)]/30 text-[var(--color-ink-soft)]"
            }`}
          >
            {stage}
          </Link>
        ))}
      </nav>

      {data.items.length === 0 ? (
        <p className="mt-6 border-y border-[var(--color-gold)]/20 py-6 text-sm text-[var(--color-ink-soft)]">
          {status ? `暂无「${status}」奏折。` : "暂无在办奏折。"}
        </p>
      ) : (
        <ul className="mt-6 divide-y divide-[var(--color-gold)]/20 border-y border-[var(--color-gold)]/20">
          {data.items.map((item) => (
            <li key={item.id} className="py-4">
              <Link
                href={`/court/${saveId}/memorials/${encodeURIComponent(item.id)}`}
                className="block min-w-0 hover:text-[var(--color-gold)]"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                  <h2 className="min-w-0 break-words text-base font-medium sm:text-lg">
                    <span className="mr-2 text-sm text-[var(--color-ink-soft)]">{item.id}</span>
                    {item.title || "（无题）"}
                  </h2>
                  <span className={`shrink-0 text-sm ${stageTone(item.stage)}`}>
                    {item.stage || "状态不详"}
                    {typeof item.due === "number" && ` · 余${item.due}旬`}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm text-[var(--color-ink-soft)]">
                  <span>上奏人：{item.author || "不详"}</span>
                  {item.kind && <span>类别：{item.kind}</span>}
                  {item.mergedCount > 0 && <span>另并 {item.mergedCount} 条</span>}
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
