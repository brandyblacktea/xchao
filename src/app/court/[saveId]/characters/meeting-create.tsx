"use client";

import { useEffect, useState } from "react";

import type { MeetingData, MeetingOption } from "./meeting-types";

/**
 * 召开会议表单（P2-2）。
 *
 * - 参会人从当前角色里选，提交稳定人物键；同一人兼任多部门只显示一次；
 * - 表单草稿按存档写 sessionStorage，切去单聊/别的会议再回来不丢；
 * - 创建成功后才清草稿，失败保留输入。
 */
export function MeetingCreatePanel({
  saveId,
  options,
  onCreated,
  onCancel,
}: {
  saveId: string;
  options: MeetingOption[];
  onCreated: (meeting: MeetingData) => void;
  onCancel: () => void;
}) {
  const storageKey = `xchao-meeting-create:${saveId}`;
  const [topic, setTopic] = useState("");
  const [agenda, setAgenda] = useState("");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(storageKey);
      if (!raw) return;
      const saved = JSON.parse(raw) as { topic?: string; agenda?: string; selected?: string[] };
      setTopic(saved.topic ?? "");
      setAgenda(saved.agenda ?? "");
      setSelected(new Set(Array.isArray(saved.selected) ? saved.selected : []));
    } catch {
      // 坏草稿不阻塞开会；用户重新填即可。
    } finally {
      // 先读完再允许自动保存，避免挂载时用空表单覆盖旧草稿。
      setHydrated(true);
    }
  }, [storageKey]);

  useEffect(() => {
    if (!hydrated) return;
    try {
      sessionStorage.setItem(
        storageKey,
        JSON.stringify({ topic, agenda, selected: [...selected] }),
      );
    } catch {
      // 无 storage 时只在内存保留。
    }
  }, [storageKey, topic, agenda, selected, hydrated]);

  function toggle(key: string): void {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  async function submit(): Promise<void> {
    if (!topic.trim() || selected.size === 0 || busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/saves/${saveId}/meetings`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": newKey() },
        body: JSON.stringify({
          topic,
          agenda: agenda.trim() || null,
          participantIds: [...selected],
        }),
      });
      const body = (await response.json()) as { ok: boolean; data?: MeetingData; error?: string };
      if (!body.ok || !body.data) {
        setError(body.error ?? "召开会议失败");
        return;
      }
      try {
        sessionStorage.removeItem(storageKey);
      } catch {
        // 忽略 storage 清理失败
      }
      onCreated(body.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="召开会议" className="border border-[var(--color-gold)]/40 p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-lg font-semibold tracking-widest">召开会议</h2>
        <button type="button" onClick={onCancel} className="text-sm text-[var(--color-ink-soft)] hover:text-[var(--color-gold)]">
          取消
        </button>
      </div>
      <p className="mt-1 text-xs text-[var(--color-ink-soft)]">
        本期会议只生成发言、纪要与决议草稿；决议状态为「待办理，尚未执行」，不掷骰、不调引擎。
      </p>

      <label className="mt-4 block text-sm">
        主题
        <input value={topic} onChange={(e) => setTopic(e.target.value)} maxLength={200}
          placeholder="如：东南倭患与军饷"
          className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1.5 text-sm outline-none focus:border-[var(--color-gold)]" />
      </label>
      <label className="mt-3 block text-sm">
        议题（可选）
        <textarea value={agenda} onChange={(e) => setAgenda(e.target.value)} rows={3} maxLength={2000}
          placeholder="要议什么、有哪些已知材料…"
          className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1.5 text-sm outline-none focus:border-[var(--color-gold)]" />
      </label>

      <fieldset className="mt-4">
        <legend className="text-sm">参会人（可跨部门；同一人兼多职只入会一次）</legend>
        <ul className="mt-2 max-h-64 space-y-1 overflow-y-auto border-y border-[var(--color-gold)]/20 py-2">
          {options.map((option) => (
            <li key={option.key}>
              <label className="flex cursor-pointer items-baseline gap-2 text-sm">
                <input type="checkbox" checked={selected.has(option.key)}
                  onChange={() => toggle(option.key)}
                  className="mt-1" />
                <span>
                  {option.name}
                  <span className="ml-2 text-xs text-[var(--color-ink-soft)]">
                    {option.posts.join("／") || "暂无在任岗位"}
                  </span>
                </span>
              </label>
            </li>
          ))}
          {options.length === 0 && <li className="text-sm text-[var(--color-ink-soft)]">当前没有可选人物。</li>}
        </ul>
        <p className="mt-1 text-xs text-[var(--color-ink-soft)]">
          已选 {selected.size} 人{selected.size > 0 ? `；创建后名单固定，调职/去职会在会议里另行提示` : ""}
        </p>
      </fieldset>

      {error && <p role="alert" className="mt-3 border-l-2 border-[var(--color-cinnabar)] pl-2 text-sm text-[var(--color-cinnabar)]">{error}</p>}
      <div className="mt-4 flex flex-wrap gap-3">
        <button type="button" onClick={() => void submit()}
          disabled={busy || !topic.trim() || selected.size === 0}
          className="border border-[var(--color-gold)] px-3 py-1.5 text-sm disabled:opacity-40">
          {busy ? "正在召开…" : "召开会议"}
        </button>
        <span className="text-xs text-[var(--color-ink-soft)]">草稿按存档保留；切换人物/会议不丢。</span>
      </div>
    </section>
  );
}

function newKey(): string {
  const bytes = new Uint8Array(8);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
