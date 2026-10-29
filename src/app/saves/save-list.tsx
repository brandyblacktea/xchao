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
  const [transfer, setTransfer] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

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

  async function sha256Hex(bytes: ArrayBuffer | Uint8Array): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  /** 导出：建会话 → 逐片下载并校验 → 组装成文件。 */
  async function exportSave(row: SaveRow): Promise<void> {
    setTransfer(`导出「${row.name}」`);
    setMessage(null);
    setError(null);
    try {
      const created = await fetch(`/api/saves/${row.id}/export/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chunkSize: 1.5 * 1024 * 1024 }),
      });
      const body = (await created.json()) as {
        ok: boolean;
        data?: {
          sessionId: string; archiveSha256: string; totalBytes: number;
          chunks: { index: number; length: number; sha256: string }[];
        };
        error?: string;
      };
      if (!body.ok || !body.data) throw new Error(body.error ?? "建立导出会话失败");
      const manifest = body.data;
      const parts: BlobPart[] = [];
      for (const c of manifest.chunks) {
        setTransfer(`导出「${row.name}」：${c.index + 1}/${manifest.chunks.length}`);
        const res = await fetch(`/api/saves/${row.id}/export/sessions/${manifest.sessionId}/chunks/${c.index}`);
        if (!res.ok) throw new Error(`第 ${c.index + 1} 片下载失败`);
        const bytes = await res.arrayBuffer();
        if (bytes.byteLength !== c.length) throw new Error(`第 ${c.index + 1} 片长度不符`);
        if (await sha256Hex(bytes) !== c.sha256) throw new Error(`第 ${c.index + 1} 片校验失败`);
        parts.push(bytes);
      }
      const blob = new Blob(parts, { type: "application/json" });
      if (blob.size !== manifest.totalBytes) throw new Error("整包长度不符");
      if (await sha256Hex(await blob.arrayBuffer()) !== manifest.archiveSha256) throw new Error("整包校验失败");
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `${row.name}-${row.id.slice(0, 8)}.xchao.json`;
      a.click();
      URL.revokeObjectURL(a.href);
      setMessage(`「${row.name}」已导出（${(blob.size / 1024 / 1024).toFixed(1)} MB，${manifest.chunks.length} 片）`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTransfer(null);
    }
  }

  /** 导入：切片 → 逐片上传 → 单事务 commit；响应丢失先查状态再重试。 */
  async function importFile(file: File): Promise<void> {
    setTransfer(`导入「${file.name}」`);
    setMessage(null);
    setError(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const chunkSize = 1.5 * 1024 * 1024;
      const chunks: Uint8Array[] = [];
      for (let i = 0; i < bytes.length; i += chunkSize) chunks.push(bytes.subarray(i, Math.min(i + chunkSize, bytes.length)));
      const hashes = await Promise.all(chunks.map((c) => sha256Hex(c)));
      const archiveSha256 = await sha256Hex(bytes.buffer);
      const beginRes = await fetch("/api/saves/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          phase: "begin",
          totalChunks: chunks.length,
          totalBytes: bytes.length,
          archiveSha256,
          chunkHashes: hashes,
          name: file.name.replace(/\.(json)$/i, "") || "导入档",
        }),
      });
      const begin = (await beginRes.json()) as { ok: boolean; data?: { importId: string }; error?: string };
      if (!begin.ok || !begin.data) throw new Error(begin.error ?? "开始导入失败");
      const importId = begin.data.importId;
      for (let i = 0; i < chunks.length; i += 1) {
        setTransfer(`导入「${file.name}」：${i + 1}/${chunks.length}`);
        const form = new FormData();
        form.set("phase", "chunk");
        form.set("importId", importId);
        form.set("index", String(i));
        form.set("sha256", hashes[i]!);
        form.set("file", new File([new Uint8Array(chunks[i]!)], `part-${i}`, { type: "application/octet-stream" }));
        const res = await fetch("/api/saves/import", { method: "POST", body: form });
        const body = (await res.json()) as { ok: boolean; error?: string };
        if (!body.ok) throw new Error(body.error ?? `第 ${i + 1} 片上传失败`);
      }
      setTransfer(`导入「${file.name}」：提交`);
      const commit = await fetch("/api/saves/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ phase: "commit", importId }),
      });
      const result = (await commit.json()) as { ok: boolean; data?: { id: string; replayed?: boolean }; error?: string };
      if (!result.ok || !result.data) throw new Error(result.error ?? "提交导入失败");
      setMessage(`导入完成：${result.data.id.slice(0, 8)}${result.data.replayed ? "（重试回执）" : ""}`);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTransfer(null);
    }
  }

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
                <span className="flex items-center gap-2 text-xs text-[var(--color-ink-soft)]">
                  <span>{r.date ?? "新朝"} · 第 {r.turn ?? 0} 回合 · 版本 {r.version}</span>
                  <button
                    type="button"
                    onClick={() => void exportSave(r)}
                    disabled={transfer !== null}
                    className="border border-[var(--color-gold)]/40 px-2 py-0.5 text-xs hover:border-[var(--color-gold)] disabled:opacity-40"
                  >
                    导出
                  </button>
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

      <section>
        <h2 className="text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">导入存档</h2>
        <p className="mt-2 text-xs text-[var(--color-ink-soft)]">
          大档会按 1.5 MiB 分片上传；旧 world.json 与旧 archive-v1 仍兼容。导入成功后只产生一份存档。
        </p>
        <input
          type="file"
          accept=".json,application/json"
          disabled={transfer !== null}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.currentTarget.value = "";
            if (file) void importFile(file);
          }}
          className="mt-3 block w-full max-w-md text-xs"
        />
        {transfer && <p className="mt-2 text-xs text-[var(--color-ink-soft)]">{transfer}…</p>}
        {message && <p className="mt-2 text-xs text-[var(--color-gold)]">{message}</p>}
      </section>
    </div>
  );
}
