"use client";

import { useEffect, useState } from "react";

/**
 * 起居注（SPEC §4.8）：每回合一行，可展开看完整结算 JSON；筛选与搜索；导出。
 *
 * 数据来自 `/api/saves/:id/annals`。正文永远是 `log.md` 的行原文；
 * `res`（完整结算 JSON）来自 `event_log` 索引，历史档没有就是 null。
 */

interface Item {
  seq: number;
  turn: number | null;
  line: string;
  kind: string;
  res: unknown;
}

const KINDS = [
  { key: "", label: "全部" },
  { key: "旨意", label: "旨意" },
  { key: "空旬", label: "空旬" },
  { key: "人事", label: "人事" },
  { key: "参数", label: "参数改动" },
  { key: "撤销", label: "撤销" },
];

export function AnnalsView({ saveId }: { saveId: string }) {
  const [items, setItems] = useState<Item[]>([]);
  const [total, setTotal] = useState(0);
  const [kind, setKind] = useState("");
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    const params = new URLSearchParams();
    if (kind) params.set("kind", kind);
    if (q) params.set("q", q);
    setLoading(true);
    fetch(`/api/saves/${saveId}/annals?${params}`, { signal: ctrl.signal })
      .then((r) => r.json())
      .then((body: { ok: boolean; data?: { items: Item[]; total: number }; error?: string }) => {
        if (!body.ok || !body.data) throw new Error(body.error ?? "读取失败");
        setItems(body.data.items);
        setTotal(body.data.total);
        setError(null);
      })
      .catch((err: unknown) => {
        if (err instanceof Error && err.name === "AbortError") return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => setLoading(false));
    return () => ctrl.abort();
  }, [saveId, kind, q]);

  const exportHref = (format: "md" | "json"): string => {
    const params = new URLSearchParams({ format });
    if (kind) params.set("kind", kind);
    if (q) params.set("q", q);
    return `/api/saves/${saveId}/annals?${params}`;
  };

  return (
    <div>
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex flex-wrap gap-1">
          {KINDS.map((k) => (
            <button
              key={k.key}
              type="button"
              onClick={() => setKind(k.key)}
              className={`border px-2.5 py-1 text-xs transition-colors ${
                kind === k.key
                  ? "border-[var(--color-gold)] text-[var(--color-gold)]"
                  : "border-[var(--color-ink-soft)]/30 text-[var(--color-ink-soft)] hover:border-[var(--color-gold)]"
              }`}
            >
              {k.label}
            </button>
          ))}
        </div>
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="搜正文…"
          className="min-w-40 flex-1 border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1 text-sm outline-none focus:border-[var(--color-gold)]"
        />
        <a href={exportHref("md")} className="text-xs text-[var(--color-ink-soft)] hover:text-[var(--color-gold)]">
          导出 Markdown
        </a>
        <a href={exportHref("json")} className="text-xs text-[var(--color-ink-soft)] hover:text-[var(--color-gold)]">
          导出 JSON
        </a>
      </div>

      <p className="mt-3 text-xs text-[var(--color-ink-soft)]">
        {loading ? "读取中…" : `共 ${total} 行，当前显示 ${items.length} 行`}
      </p>
      {error && <p className="mt-2 text-sm text-[var(--color-cinnabar)]">{error}</p>}

      <ol className="mt-3 divide-y divide-[var(--color-gold)]/20 border-y border-[var(--color-gold)]/20">
        {items.map((it) => (
          <li key={it.seq} className="py-2">
            <button
              type="button"
              onClick={() => setOpen(open === it.seq ? null : it.seq)}
              className="flex w-full items-baseline gap-3 text-left text-sm hover:text-[var(--color-gold)]"
            >
              <span className="w-10 shrink-0 text-xs tabular-nums text-[var(--color-ink-soft)]">
                {it.turn === null ? "—" : `R${it.turn}`}
              </span>
              <span className="w-14 shrink-0 text-xs text-[var(--color-ink-soft)]">{it.kind}</span>
              <span className="flex-1 leading-6">{it.line}</span>
            </button>
            {open === it.seq && (
              <pre className="mt-2 max-h-96 overflow-auto border-l-2 border-[var(--color-gold)]/40 bg-[var(--color-paper-deep)]/30 p-3 text-xs leading-5">
                {it.res ? JSON.stringify(it.res, null, 1) : "（该行为历史档，无完整结算 JSON）"}
              </pre>
            )}
          </li>
        ))}
        {!loading && items.length === 0 && (
          <li className="py-4 text-sm text-[var(--color-ink-soft)]">没有符合条件的起居注。</li>
        )}
      </ol>
    </div>
  );
}
