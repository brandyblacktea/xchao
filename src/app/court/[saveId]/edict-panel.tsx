"use client";

import { useState } from "react";

/**
 * 下旨面板（SPEC §4.3）。
 *
 * 流程：原话 → 预览（`/edicts/preview`，不写档不推进）→ 可编辑结构化字段 →
 * 提交（带 `Idempotency-Key`）→ 显示结算与旬报。
 *
 * 两条关键行为：
 * - **编辑后以结构化动作提交，不再调模型**：只要动过字段，提交就走 `fields`，
 *   服务端不再解析原话。原旨仍随 `text` 送去记入 `note`。
 * - **无 key / 解析失败也要能下旨**：预览返回 `source: "manual"` 时直接显示手填表单，
 *   不把玩家堵在门口（工单 §1.4 第三条）。
 */

interface PreviewResult {
  source: "local" | "model" | "cache" | "manual";
  route: string;
  argv: string[] | null;
  fields: Record<string, string> | null;
  estimate?: { dc: number | null; note: string };
  rejectReason?: string;
  degraded?: string;
  ms: number;
}

interface SubmitResult {
  code: number;
  report: string;
  reportSrc: string;
  logLine: string | null;
  reportRejected?: string;
  message?: string;
}

const SOURCE_LABEL: Record<string, string> = {
  local: "本地规则",
  model: "模型",
  cache: "缓存",
  manual: "手填",
};

const FIELD_LABEL: Record<string, string> = {
  type: "类别",
  target: "对象",
  amount: "银（万两）",
  grain: "粮（万石）",
  troops: "兵（万）",
  actor: "主办",
  src: "出处",
  level: "档位",
  mode: "任/免",
  post: "职",
  faction: "派系",
  need: "所需",
  on_done: "告成效果",
  from: "兵源",
  note: "原旨",
};

const FIELD_ORDER = [
  "type",
  "target",
  "amount",
  "grain",
  "troops",
  "actor",
  "src",
  "level",
  "mode",
  "post",
  "faction",
  "need",
  "on_done",
  "from",
];

export function EdictPanel({ saveId, onDone }: { saveId: string; onDone?: () => void }) {
  const [text, setText] = useState("");
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [fields, setFields] = useState<Record<string, string> | null>(null);
  const [edited, setEdited] = useState(false);
  const [busy, setBusy] = useState<"preview" | "submit" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SubmitResult | null>(null);

  async function doPreview(): Promise<void> {
    setBusy("preview");
    setError(null);
    setResult(null);
    try {
      const res = await fetch(`/api/saves/${saveId}/edicts/preview`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      const body = (await res.json()) as { ok: boolean; data?: PreviewResult; error?: string };
      if (!body.ok || !body.data) throw new Error(body.error ?? "预览失败");
      setPreview(body.data);
      setFields(body.data.fields);
      setEdited(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function doSubmit(): Promise<void> {
    setBusy("submit");
    setError(null);
    try {
      // 改过字段就用结构化字段提交（不再调模型）；没改过就用预览给的 argv
      const payload: Record<string, unknown> = { text };
      if (fields && edited) payload.fields = fields;
      else if (preview?.argv) payload.argv = preview.argv;
      else if (fields) payload.fields = fields;
      else throw new Error("没有可执行的命令：请先预览，或手填结构化字段");

      const res = await fetch(`/api/saves/${saveId}/edicts`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": `${saveId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        },
        body: JSON.stringify(payload),
      });
      const body = (await res.json()) as { ok: boolean; code: number; data?: SubmitResult; error?: string };
      if (!body.data) throw new Error(body.error ?? "下旨失败");
      setResult({ ...body.data, code: body.code, message: body.error ?? body.data.message });
      setPreview(null);
      setText("");
      onDone?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  function setField(key: string, value: string): void {
    setFields((prev) => ({ ...(prev ?? {}), [key]: value }));
    setEdited(true);
  }

  const canSubmit = Boolean(preview?.argv || fields);

  return (
    <section className="border border-[var(--color-gold)]/40 bg-[var(--color-paper-deep)]/30 p-4">
      <h2 className="text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">下旨</h2>

      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={2}
        placeholder="拨银三十万两修宣府烽堠，着秦惊鸿主办"
        className="mt-3 w-full resize-y border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-3 py-2 text-base outline-none focus:border-[var(--color-gold)]"
      />

      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={doPreview}
          disabled={busy !== null || text.trim().length === 0}
          className="border border-[var(--color-ink-soft)]/40 px-3 py-1.5 text-sm transition-colors hover:border-[var(--color-gold)] hover:text-[var(--color-gold)] disabled:opacity-40"
        >
          {busy === "preview" ? "解析中…" : "预览解析"}
        </button>
        <button
          type="button"
          onClick={doSubmit}
          disabled={busy !== null || !canSubmit}
          className="border border-[var(--color-cinnabar)]/60 bg-[var(--color-cinnabar)]/90 px-4 py-1.5 text-sm text-[var(--color-paper)] transition-opacity hover:opacity-90 disabled:opacity-40"
        >
          {busy === "submit" ? "结算中…" : "确认下旨（推进一旬）"}
        </button>
        <span className="text-xs text-[var(--color-ink-soft)]">预览不写档、不推进</span>
      </div>

      {error && (
        <p className="mt-3 border-l-2 border-[var(--color-cinnabar)] pl-3 text-sm text-[var(--color-cinnabar)]">
          {error}
        </p>
      )}

      {preview?.degraded && (
        <p className="mt-3 text-sm text-[var(--color-ink-soft)]">提示：{preview.degraded}</p>
      )}

      {preview?.rejectReason && (
        <p className="mt-3 border-l-2 border-[var(--color-gold)] pl-3 text-sm">
          此旨未能施行：{preview.rejectReason}
          <span className="ml-2 text-xs text-[var(--color-ink-soft)]">（可改原话重试，或手填）</span>
        </p>
      )}

      {preview && (
        <div className="mt-4 border-t border-[var(--color-gold)]/25 pt-3">
          <div className="flex flex-wrap items-baseline gap-3 text-xs text-[var(--color-ink-soft)]">
            <span>解析来源：{SOURCE_LABEL[preview.source] ?? preview.source}</span>
            <span>路由：{preview.route}</span>
            <span>{preview.ms}ms</span>
            {edited && <span className="text-[var(--color-gold)]">已编辑：提交时不再调模型</span>}
          </div>

          {fields && (
            <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
              {FIELD_ORDER.filter((k) => k in fields).map((key) => (
                <label key={key} className="block">
                  <span className="text-xs text-[var(--color-ink-soft)]">{FIELD_LABEL[key] ?? key}</span>
                  <input
                    value={fields[key] ?? ""}
                    onChange={(e) => setField(key, e.target.value)}
                    className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1 text-sm outline-none focus:border-[var(--color-gold)]"
                  />
                </label>
              ))}
            </div>
          )}

          {preview.estimate?.note && (
            <p className="mt-2 text-xs text-[var(--color-ink-soft)]">{preview.estimate.note}</p>
          )}
        </div>
      )}

      {result && (
        <div className="mt-4 border-t border-[var(--color-gold)]/25 pt-3">
          <p className="text-sm text-[var(--color-ink-soft)]">
            {result.message ?? ""}
            {result.reportSrc === "template" && "（旬报用模板兜底）"}
          </p>
          <pre className="mt-2 whitespace-pre-wrap font-[inherit] text-sm leading-7">{result.report}</pre>
          {result.reportRejected && (
            <p className="mt-2 text-xs text-[var(--color-cinnabar)]">
              模型旬报未通过数字校验：{result.reportRejected}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
