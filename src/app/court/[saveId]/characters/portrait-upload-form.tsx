"use client";

import { useCallback, useRef, useState } from "react";

import {
  PORTRAIT_ASPECT_CSS,
  isPortraitRatio,
  portraitKey,
  type PortraitRow,
} from "@/lib/portrait/core";

/**
 * 形象管理 / 对话窗「换装」共用的上传表单（SPEC §3.9）。
 *
 * 这里集中上传流程：2:3 前端预检、multipart POST `/api/saves/:id/portraits`、
 * 成功/失败提示、上传完成回调。人物详情的「形象管理」与悬浮对话窗的换装面板
 * 都引这一份，不复制第二套；接口只有一个，没有新增。
 */

export interface PortraitUploadFormProps {
  saveId: string;
  characterKey: string;
  name: string;
  /** 上传成功（已设为当前形象）后通知上层刷新形象库。 */
  onUploaded?: () => void;
}

export function PortraitUploadForm({ saveId, characterKey, name, onUploaded }: PortraitUploadFormProps) {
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
      onUploaded?.();
    } catch (err) {
      setMessage({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }, [saveId, characterKey, outfit, expression, state, onUploaded]);

  return (
    <div>
      <div className="flex flex-wrap items-end gap-2 text-xs">
        <label>
          服装
          <input value={outfit} onChange={(e) => setOutfit(e.target.value)} disabled={busy}
            className="mt-1 block w-24 border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1" />
        </label>
        <label>
          表情
          <input value={expression} onChange={(e) => setExpression(e.target.value)} disabled={busy}
            className="mt-1 block w-24 border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1" />
        </label>
        <label>
          状态
          <input value={state} onChange={(e) => setState(e.target.value)} disabled={busy}
            className="mt-1 block w-24 border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1" />
        </label>
        <label className="inline-block">
          上传立绘
          <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" disabled={busy}
            aria-label={`上传${name}的新立绘`}
            onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); }}
            className="mt-1 block w-56 text-[11px]" />
        </label>
      </div>
      {busy && <p className="mt-2 text-xs text-[var(--color-ink-soft)]">上传中…</p>}
      {message && (
        <p className={`mt-2 text-xs ${message.kind === "ok" ? "text-[var(--color-gold)]" : "text-[var(--color-cinnabar)]"}`}>
          {message.text}
        </p>
      )}
    </div>
  );
}

/** 形象列表里的小图：不引 `PortraitImage` 的失败回退（要显示全部图，坏了也看得出来）。 */
export function PortraitThumb({ saveId, portrait, name }: { saveId: string; portrait: PortraitRow; name: string }) {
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
