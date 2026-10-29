"use client";

import { useCallback, useRef, useState } from "react";

import {
  PORTRAIT_ASPECT_CSS,
  isPortraitRatio,
  placeholderText,
  portraitKey,
  type PortraitRow,
} from "@/lib/portrait/core";
import { usePortraitLibrary } from "./portrait-view";

/**
 * 形象管理（SPEC §3.9「玩家可上传、管理和手动切换已有形象」）。
 *
 * 三条与规格对应的纪律：
 *
 * 1. **比例在前端也提示一次**：`accept` 只收图片，并在上传前用 `createImageBitmap`
 *    读尺寸预检；不合 2:3 就当场说清，不把用户白白传一趟（服务端仍然会再挡一次，
 *    那是权威判定，前端只做体验）。
 * 2. **手动切换优先**：这里的切换都标 `manual`，AI 建议晚到也不会覆盖。
 * 3. **缺图/换图都不清空聊天**：本组件只管形象，不碰会话状态。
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
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [outfit, setOutfit] = useState("朝服");
  const [expression, setExpression] = useState("平静");
  const [state, setState] = useState("常态");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const upload = useCallback(async (file: File): Promise<void> => {
    setMessage(null);
    // 前端预检：读得到宽高就先挡一次，省一趟往返。
    // 判据用 core 的 `isPortraitRatio`（与迁移/预检/服务端同一处，R17-7）。
    try {
      const bitmap = await createImageBitmap(file);
      const size = { width: bitmap.width, height: bitmap.height };
      bitmap.close();
      if (!isPortraitRatio(size)) {
        const ratio = size.width / size.height;
        setMessage({
          kind: "err",
          text: `这张图是 ${size.width}×${size.height}（宽:高≈${Math.round(ratio * 100) / 100}:1），需要宽:高 = 2:3（竖向）。横图裁成 2:3 会切掉人物。`,
        });
        return;
      }
    } catch {
      // 读不出来就交给服务端判（它只认 PNG/JPEG/WebP）
    }

    setBusy(true);
    try {
      const form = new FormData();
      form.set("character", characterKey);
      form.set("outfit", outfit.trim() || "常态");
      form.set("expression", expression.trim() || "平静");
      form.set("state", state.trim() || "常态");
      form.set("select", "true");
      form.set("file", file);
      const res = await fetch(`/api/saves/${saveId}/portraits`, { method: "POST", body: form });
      const body = (await res.json()) as { ok: boolean; error?: string };
      if (!body.ok) {
        setMessage({ kind: "err", text: body.error ?? "上传失败" });
        return;
      }
      setMessage({ kind: "ok", text: `已上传「${outfit}·${expression}·${state}」并设为当前形象` });
      reload();
      onChanged?.();
    } catch (err) {
      setMessage({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }, [saveId, characterKey, outfit, expression, state, reload, onChanged]);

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
                <Thumb saveId={saveId} portrait={p} name={name} />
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

      <div className="mt-4 flex flex-wrap items-end gap-2 text-xs">
        <label>
          服装
          <input value={outfit} onChange={(e) => setOutfit(e.target.value)}
            className="mt-1 block w-24 border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1" />
        </label>
        <label>
          表情
          <input value={expression} onChange={(e) => setExpression(e.target.value)}
            className="mt-1 block w-24 border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1" />
        </label>
        <label>
          状态
          <input value={state} onChange={(e) => setState(e.target.value)}
            className="mt-1 block w-24 border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1" />
        </label>
        <label className="inline-block">
          上传立绘
          <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" disabled={busy}
            onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); }}
            className="mt-1 block w-56 text-[11px]" />
        </label>
      </div>

      {message && (
        <p className={`mt-2 text-xs ${message.kind === "ok" ? "text-[var(--color-gold)]" : "text-[var(--color-cinnabar)]"}`}>
          {message.text}
        </p>
      )}
    </section>
  );
}

/** 管理面板里的小图：不引 `PortraitImage` 的失败回退（这里要显示全部图，坏了也看得出来）。 */
function Thumb({ saveId, portrait, name }: { saveId: string; portrait: PortraitRow; name: string }) {
  const [broken, setBroken] = useState(false);
  if (broken) {
    return (
      <div style={{ aspectRatio: PORTRAIT_ASPECT_CSS }} role="img" aria-label={`${name}的这张图读不出来`}
        className="flex w-full items-center justify-center border border-[var(--color-cinnabar)]/40 text-[var(--color-cinnabar)]">
        <span className="text-[10px]">图坏了</span>
      </div>
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={`/api/saves/${saveId}/portraits/${portrait.id}`} alt={`${name} ${portraitKey(portrait)}`}
      width={portrait.width} height={portrait.height}
      style={{ aspectRatio: PORTRAIT_ASPECT_CSS }}
      onError={() => setBroken(true)}
      className="w-full border border-[var(--color-gold)]/25 object-cover object-top" />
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
