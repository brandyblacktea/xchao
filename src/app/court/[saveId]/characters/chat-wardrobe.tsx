"use client";

import { useEffect, useRef, useState } from "react";

import type { PortraitRow } from "@/lib/portrait/core";

import { PortraitThumb, PortraitUploadForm } from "./portrait-upload-form";

/**
 * 悬浮对话窗里的「换装」面板（SPEC §4.9 第 9 条，2026-10-31 产品方追加）。
 *
 * - 列出该角色已有形象的缩略图，标出「服装·表情·状态」与当前形象；点一张即
 *   通过现有形象接口「设为当前」（服务端记 manual，AI 晚到的建议不覆盖）；
 * - 上传新形象复用 `PortraitUploadForm`（与人物详情「形象管理」同一份表单、
 *   同一个 `/api/saves/:id/portraits` 接口，没有新增接口）；
 * - 只改形象：不清空对话与草稿、不调模型、不推进回合；
 * - Esc 的关闭顺序由外层 ChatPanel 统一处理（放大层 → 换装面板 → 对话窗）。
 */
export function ChatWardrobe({
  saveId,
  characterKey,
  name,
  all,
  currentId,
  onChanged,
  onClose,
}: {
  saveId: string;
  characterKey: string;
  name: string;
  all: PortraitRow[];
  currentId: string | null;
  /** 切换/上传后刷新形象库（窗里的立绘随即更新）。 */
  onChanged: () => void;
  onClose: () => void;
}) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  async function selectPortrait(portrait: PortraitRow): Promise<void> {
    setBusy(portrait.id);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/saves/${saveId}/portraits`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ character: characterKey, op: "select", portraitId: portrait.id }),
      });
      const body = (await res.json()) as { ok: boolean; error?: string };
      if (!body.ok) {
        setError(body.error ?? "切换形象失败");
        return;
      }
      onChanged();
      setNotice(`已换为「${portrait.outfit}·${portrait.expression}·${portrait.state}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`${name}的换装`}
      data-testid="chat-wardrobe"
      className="absolute inset-0 z-40 flex flex-col bg-[var(--color-paper)]"
    >
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--color-gold)]/30 px-4 py-3">
        <h2 className="text-base font-medium tracking-widest">换装 · {name}</h2>
        <button
          type="button"
          ref={closeRef}
          onClick={onClose}
          className="border border-[var(--color-gold)]/50 px-3 py-1.5 text-sm hover:bg-[var(--color-gold)]/10"
        >
          关闭
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        <p className="text-xs leading-6 text-[var(--color-ink-soft)]">
          点一张即设为当前形象（记为手动选择，AI 晚到的建议不会覆盖）；上传新形象与人物详情「形象管理」共用同一个接口。
        </p>

        {all.length === 0 ? (
          <p className="mt-4 text-sm text-[var(--color-ink-soft)]">尚无形象，可上传。</p>
        ) : (
          <ul className="mt-3 grid grid-cols-3 gap-3 sm:grid-cols-4">
            {all.map((portrait) => {
              const selected = portrait.id === currentId;
              return (
                <li key={portrait.id}>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void selectPortrait(portrait)}
                    aria-pressed={selected}
                    data-testid={`wardrobe-item-${portrait.id}`}
                    className={`block w-full text-left ${selected ? "outline outline-2 outline-[var(--color-gold)]" : ""} disabled:opacity-40`}
                  >
                    <PortraitThumb saveId={saveId} portrait={portrait} name={name} />
                    <span className="mt-1 block truncate text-[10px] text-[var(--color-ink-soft)]">
                      {portrait.outfit}·{portrait.expression}·{portrait.state}
                      {selected ? "（当前）" : ""}
                      {portrait.source === "manual" ? " · 手动" : ""}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        {notice && <p className="mt-2 text-xs text-[var(--color-gold)]">{notice}</p>}
        {error && (
          <p role="alert" className="mt-2 border-l-2 border-[var(--color-cinnabar)] pl-2 text-sm text-[var(--color-cinnabar)]">
            {error}
          </p>
        )}

        <div className="mt-5 border-t border-[var(--color-gold)]/30 pt-4">
          <h3 className="text-sm font-medium tracking-widest">上传新形象</h3>
          <p className="mt-1 text-xs text-[var(--color-ink-soft)]">比例须为宽:高 = 2:3（竖向）。</p>
          <div className="mt-2">
            <PortraitUploadForm
              saveId={saveId}
              characterKey={characterKey}
              name={name}
              onUploaded={() => { onChanged(); setNotice("已上传新形象并设为当前形象。"); }}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
