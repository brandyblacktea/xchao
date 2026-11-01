"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

import { latestUndoableAnnalsItem, requestUndo, type AnnalsLineLike } from "./undo-action";

/**
 * 朝堂首页的「收回成命」（单步，不经模型）。
 *
 * - 按钮直接走既有 `POST /api/saves/:id/undo`（与下旨面板共用 `requestUndo`），
 *   模型路由全部未配置时也能用；
 * - 点后先读只读的起居注接口，把**最新一条未作废**的行摆出来确认，不写档；
 * - 引擎拒办（自动推进开 + 最近一步空旬 → code 3「天时已过」）原样显示；
 * - 强制撤销（连空旬一并撤回）只对管理员显示；
 * - 原来经下旨框解析出 undo 的路径保留不动。
 */
export function UndoButton({ saveId, canForce }: { saveId: string; canForce: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [latest, setLatest] = useState<AnnalsLineLike | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [force, setForce] = useState(false);

  async function openConfirm(): Promise<void> {
    setOpen(true);
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/saves/${saveId}/annals`);
      const body = (await res.json()) as { ok: boolean; data?: { items?: AnnalsLineLike[] }; error?: string };
      if (!body.ok || !body.data) throw new Error(body.error ?? "读取起居注失败");
      setLatest(latestUndoableAnnalsItem(body.data.items ?? []));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  async function confirmUndo(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const result = await requestUndo(saveId, force);
      if (!result.ok) {
        // code 3 = 天时已过（自动推进开、最近一步是空旬）；照实显示引擎原话。
        setError(result.error ?? "撤销失败");
        return;
      }
      setOpen(false);
      setNotice("已收回成命。");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={() => void openConfirm()}
        disabled={busy}
        data-testid="home-undo"
        className="border border-[var(--color-ink-soft)]/40 px-3 py-1.5 text-sm transition-colors hover:border-[var(--color-cinnabar)] hover:text-[var(--color-cinnabar)] disabled:opacity-40"
      >
        收回成命
      </button>
      <span className="text-xs text-[var(--color-ink-soft)]">不经模型，直接撤最近一步</span>
      {notice && <span className="text-xs text-[var(--color-gold)]">{notice}</span>}

      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div role="dialog" aria-modal="true" aria-label="确认收回成命" data-testid="undo-confirm"
            className="w-full max-w-lg border border-[var(--color-gold)]/50 bg-[var(--color-paper)] p-4 shadow-2xl">
            <h2 className="text-base font-medium tracking-widest">收回成命</h2>
            <p className="mt-2 text-sm text-[var(--color-ink-soft)]">将收回最近一步，确认下面这条？</p>

            <div className="mt-3 border-l-2 border-[var(--color-gold)] pl-3 text-sm">
              {loading ? (
                <p className="text-[var(--color-ink-soft)]">正在读取起居注…</p>
              ) : latest ? (
                <>
                  <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{latest.line}</p>
                  <p className="mt-1 text-xs text-[var(--color-ink-soft)]">
                    第 {latest.turn ?? "?"} 回合{latest.kind ? ` · ${latest.kind}` : ""}
                  </p>
                </>
              ) : (
                <p className="text-[var(--color-ink-soft)]">起居注里没有可收回的记录。</p>
              )}
            </div>

            {canForce && (
              <label className="mt-3 flex items-center gap-2 text-xs text-[var(--color-ink-soft)]">
                <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
                强制（连空旬一并撤回，仅管理员）
              </label>
            )}

            {error && (
              <p role="alert" className="mt-3 border-l-2 border-[var(--color-cinnabar)] pl-2 text-sm text-[var(--color-cinnabar)]">
                {error}
              </p>
            )}

            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <button type="button" onClick={() => setOpen(false)} disabled={busy}
                className="border border-[var(--color-ink-soft)]/40 px-3 py-1.5 text-sm disabled:opacity-40">
                取消
              </button>
              <button type="button" onClick={() => void confirmUndo()} disabled={busy || loading || !latest}
                className="border border-[var(--color-cinnabar)]/60 bg-[var(--color-cinnabar)]/90 px-3 py-1.5 text-sm text-[var(--color-paper)] disabled:opacity-40">
                {busy ? "撤销中…" : "确认收回"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
