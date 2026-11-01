"use client";

import { useCallback, useState } from "react";

import { PORTRAIT_ASPECT_CSS, placeholderText, portraitKey } from "@/lib/portrait/core";
import { usePortraitLibrary } from "./portrait-view";
import { PortraitThumb, PortraitUploadForm } from "./portrait-upload-form";

/**
 * 形象管理（SPEC §3.9「玩家可上传、管理和手动切换已有形象」）。
 *
 * 三条与规格对应的纪律：
 *
 * 1. **比例在前端也提示一次**：上传表单先用 `createImageBitmap` 读尺寸预检；
 *    不合 2:3 就当场说清，不把用户白白传一趟（服务端仍然会再挡一次，那是权威判定）。
 * 2. **手动切换优先**：这里的切换都标 `manual`，AI 建议晚到也不会覆盖。
 * 3. **缺图/换图都不清空聊天**：本组件只管形象，不碰会话状态。
 *
 * 上传表单与缩略图抽到 `portrait-upload-form.tsx`，对话窗「换装」面板共用同一份。
 */

interface Props {
  saveId: string;
  characterKey: string;
  name: string;
  /** 上层版本号：切换后自增，让别处的立绘一起刷新 */
  version?: number;
  /** 切换/上传/删除后通知上层 */
  onChanged?: () => void;
}

export function PortraitManager({ saveId, characterKey, name, version = 0, onChanged }: Props) {
  const { current, all, missingReason, reload } = usePortraitLibrary(saveId, characterKey, version);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const act = useCallback(async (body: Record<string, unknown>, okText: string): Promise<void> => {
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch(`/api/saves/${saveId}/portraits`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ character: characterKey, ...body }),
      });
      const out = (await res.json()) as { ok: boolean; error?: string };
      if (!out.ok) {
        setMessage({ kind: "err", text: out.error ?? "操作失败" });
        return;
      }
      setMessage({ kind: "ok", text: okText });
      reload();
      onChanged?.();
    } catch (err) {
      setMessage({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }, [saveId, characterKey, reload, onChanged]);

  return (
    <section aria-label={`${name}的形象管理`} className="mt-6 border-t border-[var(--color-gold)]/30 pt-4">
      <h3 className="text-sm font-medium tracking-widest">形象管理</h3>
      <p className="mt-1 text-xs text-[var(--color-ink-soft)]">
        比例须为宽:高 = 2:3（竖向）。{missingReason ? `当前：${missingReason}。` : ""}
      </p>

      {all.length > 0 && (
        <ul className="mt-3 flex flex-wrap gap-3">
          {all.map((p) => (
            <li key={p.id} className="w-24">
              <button type="button" disabled={busy} onClick={() => void act({ op: "select", portraitId: p.id }, "已切换为当前形象")}
                aria-pressed={p.id === current?.id}
                className={`block w-full text-left ${p.id === current?.id ? "outline outline-2 outline-[var(--color-gold)]" : ""}`}>
                <PortraitThumb saveId={saveId} portrait={p} name={name} />
                <span className="mt-1 block truncate text-[10px] text-[var(--color-ink-soft)]">
                  {portraitKey(p)}{p.id === current?.id ? "（当前）" : ""}{p.source === "manual" ? " · 手动" : ""}
                </span>
              </button>
              <button type="button" disabled={busy} onClick={() => void act({ op: "delete", portraitId: p.id }, "已删除")}
                className="mt-1 text-[10px] text-[var(--color-cinnabar)] hover:underline">
                删除
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className="mt-4 border-t border-[var(--color-gold)]/20 pt-3">
        <PortraitUploadForm
          saveId={saveId}
          characterKey={characterKey}
          name={name}
          onUploaded={() => { reload(); onChanged?.(); }}
        />
      </div>

      {message && (
        <p className={`mt-2 text-xs ${message.kind === "ok" ? "text-[var(--color-gold)]" : "text-[var(--color-cinnabar)]"}`}>
          {message.text}
        </p>
      )}
    </section>
  );
}

/** 缺图时的姓名占位（管理面板之外的地方也可以直接用）。 */
export function NamePlaceholder({ name, className = "" }: { name: string; className?: string }) {
  return (
    <div style={{ aspectRatio: PORTRAIT_ASPECT_CSS }} role="img" aria-label={`${name}（暂无立绘）`}
      className={`flex items-center justify-center border border-[var(--color-gold)]/30 bg-[var(--color-paper)] text-[var(--color-ink-soft)] ${className}`}>
      <span className="text-2xl tracking-widest">{placeholderText(name)}</span>
    </div>
  );
}
