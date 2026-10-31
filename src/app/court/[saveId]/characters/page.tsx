import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { requireUser } from "@/auth/current-user";

import { loadOrgView } from "../data";
import { CharactersView } from "./characters-view";
import { OrgPanel } from "./org-panel";

/**
 * 宫府页（SPEC §4.12；2026-10-31 产品方把「角色」页签改名为「宫府」）。
 *
 * 左栏按部门列成员与会议历史，主区看任职、进入单聊（P2-1）或会议（P2-2）。
 * 参会者立绘栏（R15）与拟旨流转留后续阶段。
 *
 * 访问控制：`loadOrgView` 按 `userId` 过滤，跨用户拿不到别人的档。
 */
export const dynamic = "force-dynamic";

/** 浏览器标题也指这一页；2026-10-31 产品方把「角色」页改名为「宫府」。 */
export const metadata: Metadata = { title: "宫府 · X朝" };

export default async function CharactersPage({ params, searchParams }: {
  params: Promise<{ saveId: string }>;
  searchParams: Promise<{ group?: string | string[] }>;
}) {
  const { saveId } = await params;
  const user = await requireUser(`/court/${saveId}/characters`);
  const group = (await searchParams).group;
  const data = await loadOrgView(saveId, user.id);
  if (!data) redirect("/saves");

  return (
    <main className="mx-auto min-h-dvh max-w-5xl px-5 py-8">
      <header className="flex flex-wrap items-baseline justify-between gap-3 border-b border-[var(--color-gold)]/40 pb-4">
        <div className="flex min-w-0 flex-wrap items-baseline gap-3">
          <h1 className="text-xl font-semibold tracking-[0.2em]">宫府</h1>
          <span className="text-sm text-[var(--color-ink-soft)]">
            {data.save.date} · 第 {data.save.turn} 回合
          </span>
        </div>
        <nav className="flex gap-4 text-sm text-[var(--color-ink-soft)]">
          <Link href={`/court/${saveId}`} className="hover:text-[var(--color-gold)]">
            回朝堂
          </Link>
          <Link href={`/court/${saveId}/annals`} className="hover:text-[var(--color-gold)]">
            起居注
          </Link>
        </nav>
      </header>

      <div className="mt-6">
        <CharactersView key={typeof group === "string" ? group : ""} view={data.view} initialGroup={typeof group === "string" ? group : ""} saveId={saveId} />
      </div>

      <OrgPanel
        saveId={saveId}
        enabled={data.enabled}
        saveVersion={data.save.version}
        orgRevision={data.orgRevision}
        units={(data.ext?.units ?? []).map((u) => ({ id: u.id, name: u.name, status: u.status }))}
        positions={(data.ext?.positions ?? []).map((p) => ({ id: p.id, unitId: p.unitId, name: p.name, head: p.head }))}
        characters={(data.ext?.characters ?? []).map((c) => ({ id: c.id, engineName: c.engineName, status: c.status }))}
        appointments={(data.ext?.appointments ?? []).map((a) => ({
          id: a.id, characterId: a.characterId, positionId: a.positionId,
          status: a.status, primary: a.primary, startTurn: a.startTurn, endTurn: a.endTurn ?? null,
        }))}
        draft={(data.draft as { ops: unknown[]; note?: string | null; blocked?: boolean } | null) ?? null}
        draftStale={data.draftStale}
      />
    </main>
  );
}
