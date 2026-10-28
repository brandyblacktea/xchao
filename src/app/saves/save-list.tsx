"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

/**
 * 存档列表与新开一朝（SPEC §4.10 的「我的朝代」上半部）。
 *
 * 开一朝 = 落一行 `save` + 引擎跑一次 `init`，初始档与 `python3 sim.py init`
 * 逐字节一致（W1 的 `createSave`）。这里只负责把它做成能点的界面。
 */

interface SaveRow {
  id: string;
  name: string;
  turn: number | null;
  date: string | null;
  version: number;
  updatedAt: string;
}

export function SaveList() {
  const [rows, setRows] = useState<SaveRow[]>([]);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async (): Promise<void> => {
    const res = await fetch("/api/saves");
    const body = (await res.json()) as { ok: boolean; data?: SaveRow[]; error?: string };
    if (body.ok && body.data) setRows(body.data);
    else setError(body.error ?? "读取存档失败");
    setLoading(false);
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function create(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/saves", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": `new-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        },
        body: JSON.stringify({ name: name.trim() || "新朝" }),
      });
      const body = (await res.json()) as { ok: boolean; data?: { id: string }; error?: string };
      if (!body.ok || !body.data) throw new Error(body.error ?? "建档失败");
      window.location.href = `/court/${body.data.id}`;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  return (
    <div className="space-y-8">
      {error && <p className="border-l-2 border-[var(--color-cinnabar)] pl-3 text-sm text-[var(--color-cinnabar)]">{error}</p>}

      <section>
        <h2 className="text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">我的朝代</h2>
        {loading ? (
          <p className="mt-2 text-sm text-[var(--color-ink-soft)]">读取中…</p>
        ) : rows.length === 0 ? (
          <p className="mt-2 text-sm text-[var(--color-ink-soft)]">还没有朝代。</p>
        ) : (
          <ul className="mt-3 divide-y divide-[var(--color-gold)]/20 border-y border-[var(--color-gold)]/20">
            {rows.map((r) => (
              <li key={r.id} className="flex flex-wrap items-baseline justify-between gap-2 py-2.5">
                <Link href={`/court/${r.id}`} className="text-base hover:text-[var(--color-gold)]">
                  {r.name}
                </Link>
                <span className="text-xs text-[var(--color-ink-soft)]">
                  {r.date ?? "新朝"} · 第 {r.turn ?? 0} 回合 · 版本 {r.version}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h2 className="text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">新开一朝</h2>
        <div className="mt-3 flex flex-wrap gap-2">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="朝代名（如：嘉靖朝）"
            className="min-w-48 flex-1 border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-3 py-1.5 text-sm outline-none focus:border-[var(--color-gold)]"
          />
          <button
            type="button"
            onClick={create}
            disabled={busy}
            className="border border-[var(--color-cinnabar)]/60 bg-[var(--color-cinnabar)]/90 px-4 py-1.5 text-sm text-[var(--color-paper)] disabled:opacity-40"
          >
            {busy ? "开创中…" : "开创"}
          </button>
        </div>
        <p className="mt-2 text-xs text-[var(--color-ink-soft)]">
          新局参数一律取引擎初值（advance=1、train_xun=6、mu_rent=0），平衡规则默认开。
        </p>
      </section>
    </div>
  );
}
