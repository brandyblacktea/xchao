import Link from "next/link";
import { redirect } from "next/navigation";

import { requireUser } from "@/auth/current-user";

import { AnnalsView } from "../annals-view";
import { loadCourt } from "../data";

/** 起居注 / 实录（SPEC §4.8）。 */
export const dynamic = "force-dynamic";

export default async function AnnalsPage({ params }: { params: Promise<{ saveId: string }> }) {
  const user = await requireUser("/");
  const { saveId } = await params;
  const court = await loadCourt(saveId, user.id);
  if (!court) redirect("/saves");

  return (
    <main className="mx-auto min-h-dvh max-w-4xl px-5 py-8">
      <header className="flex flex-wrap items-baseline justify-between gap-3 border-b border-[var(--color-gold)]/40 pb-4">
        <div className="flex items-baseline gap-3">
          <h1 className="text-xl font-semibold tracking-[0.2em]">起居注</h1>
          <span className="text-sm text-[var(--color-ink-soft)]">
            {court.save.date} · 第 {court.save.turn} 回合
          </span>
        </div>
        <nav className="flex gap-4 text-sm text-[var(--color-ink-soft)]">
          <Link href={`/court/${saveId}`} className="hover:text-[var(--color-gold)]">
            回朝堂
          </Link>
        </nav>
      </header>
      <div className="mt-6">
        <AnnalsView saveId={saveId} />
      </div>
    </main>
  );
}
