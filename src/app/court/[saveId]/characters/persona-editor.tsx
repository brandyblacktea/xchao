"use client";

import { useCallback, useEffect, useState } from "react";

import { PERSONA_LIMITS } from "@/lib/chat/persona-fields";

/**
 * 人物详情里的「编辑人设」面板（SPEC §4.9「角色人设可改」）。
 *
 * 只做玩家手动编辑：读写本存档的角色卡（首次保存从全局默认卡复制），
 * 可「恢复默认」。所有修改只影响对话内容与风格，不改任何数值、
 * 不推进回合、不调模型、不计召见轮数。
 *
 * 挂载入口由人物详情页负责（线 C③ 合并后再加按钮）；本组件自带
 * 读取、保存、恢复默认与错误提示，不依赖页面其它状态。
 */

interface PersonaPayload {
  saveId: string;
  characterId: string | null;
  name: string;
  persona: string | null;
  conduct: string | null;
  voice: string | null;
  selfRef: string | null;
  examples: string[];
  customized: boolean;
  updatedAt: string | null;
  defaults: {
    persona: string | null;
    conduct: string | null;
    voice: string | null;
    selfRef: string | null;
    examples: string[];
  };
}

interface Props {
  saveId: string;
  /** 稳定人物 ID 或旧姓名（接口都接受） */
  characterId: string;
}

const EMPTY_FORM = { persona: "", conduct: "", voice: "", selfRef: "", examples: [] as string[] };

export function PersonaEditor({ saveId, characterId }: Props) {
  const [form, setForm] = useState(EMPTY_FORM);
  const [customized, setCustomized] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const url = `/api/saves/${encodeURIComponent(saveId)}/characters/${encodeURIComponent(characterId)}/persona`;

  const applyPayload = useCallback((data: PersonaPayload) => {
    setForm({
      persona: data.persona ?? "",
      conduct: data.conduct ?? "",
      voice: data.voice ?? "",
      selfRef: data.selfRef ?? "",
      examples: data.examples.length > 0 ? data.examples : [],
    });
    setCustomized(data.customized);
    setUpdatedAt(data.updatedAt);
  }, []);

  const load = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      setLoading(true);
      setError(null);
      try {
        const response = await fetch(url, { cache: "no-store", signal });
        const body = (await response.json()) as { ok: boolean; data?: PersonaPayload; error?: string };
        if (signal?.aborted) return;
        if (!body.ok || !body.data) throw new Error(body.error ?? "读取人设失败");
        applyPayload(body.data);
      } catch (err) {
        if (signal?.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        // 已取消的旧读取不能提前解锁表单，否则迟到的读取会覆盖保存后的显示。
        if (!signal?.aborted) setLoading(false);
      }
    },
    [url, applyPayload],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function save(): Promise<void> {
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      const response = await fetch(url, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          persona: form.persona,
          conduct: form.conduct,
          voice: form.voice,
          selfRef: form.selfRef,
          examples: form.examples,
          expectedUpdatedAt: updatedAt,
        }),
      });
      const body = (await response.json()) as { ok: boolean; data?: PersonaPayload; error?: string };
      if (!response.ok || !body.ok || !body.data) {
        const failure = new Error(body.error ?? `保存人设失败（HTTP ${response.status}）`) as Error & { status?: number };
        failure.status = response.status;
        throw failure;
      }
      applyPayload(body.data);
      setMessage("已保存：从下一句对话起生效（单聊与会议同时生效）。");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      // 并发冲突（409）：静默刷新时间戳，保留用户正在编辑的内容。
      if ((err as { status?: number }).status === 409) void reloadAfterConflict();
    } finally {
      setSaving(false);
    }
  }

  async function reloadAfterConflict(): Promise<void> {
    // 只在出错后静默刷新时间戳，不覆盖用户正在编辑的内容：重新读取会让用户
    // 丢掉未保存修改，所以这里只刷新 updatedAt，保留表单。
    try {
      const response = await fetch(url, { cache: "no-store" });
      const body = (await response.json()) as { ok: boolean; data?: PersonaPayload };
      if (body.ok && body.data) setUpdatedAt(body.data.updatedAt);
    } catch {
      // 刷新失败不覆盖原错误；用户可手动再保存。
    }
  }

  async function reset(): Promise<void> {
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      const response = await fetch(url, { method: "DELETE" });
      const body = (await response.json()) as { ok: boolean; data?: PersonaPayload; error?: string };
      if (!response.ok || !body.ok || !body.data) {
        throw new Error(body.error ?? `恢复默认失败（HTTP ${response.status}）`);
      }
      applyPayload(body.data);
      setMessage("已恢复默认：本存档卡已删除，回到全局角色卡。");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  function setExample(index: number, value: string): void {
    setForm((prev) => ({
      ...prev,
      examples: prev.examples.map((item, i) => (i === index ? value : item)),
    }));
  }

  function addExample(): void {
    setForm((prev) =>
      prev.examples.length >= PERSONA_LIMITS.examplesMax
        ? prev
        : { ...prev, examples: [...prev.examples, ""] },
    );
  }

  function removeExample(index: number): void {
    setForm((prev) => ({ ...prev, examples: prev.examples.filter((_, i) => i !== index) }));
  }

  const disabled = loading || saving;

  return (
    <section aria-label="编辑人设" className="space-y-4 border border-[var(--color-gold)]/40 bg-[var(--color-paper)] p-4">
      <header className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--color-gold)]/30 pb-2">
        <h3 className="text-sm font-medium tracking-widest text-[var(--color-gold)]">编辑人设</h3>
        <span className="text-xs text-[var(--color-ink-soft)]">
          {customized ? "已自定义" : "默认"}
        </span>
      </header>

      <p className="text-xs text-[var(--color-ink-soft)]">
        只影响角色对话的内容与风格；不改忠诚、好感、派系、职权或引擎判定，也不推进回合、不计召见轮数。
      </p>

      {loading ? (
        <p className="text-sm text-[var(--color-ink-soft)]">读取人设…</p>
      ) : (
        <div className="space-y-3">
          <label className="block text-xs text-[var(--color-ink-soft)]">
            个性
            <textarea
              value={form.persona}
              onChange={(event) => setForm((prev) => ({ ...prev, persona: event.target.value }))}
              maxLength={PERSONA_LIMITS.persona}
              rows={4}
              placeholder="性情、好恶、心结"
              className="mt-1 block w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-3 py-1.5 text-sm outline-none focus:border-[var(--color-gold)]"
              disabled={disabled}
            />
          </label>

          <label className="block text-xs text-[var(--color-ink-soft)]">
            行事风格
            <textarea
              value={form.conduct}
              onChange={(event) => setForm((prev) => ({ ...prev, conduct: event.target.value }))}
              maxLength={PERSONA_LIMITS.conduct}
              rows={3}
              placeholder="办事和进言的倾向：谨慎或敢言、守成或激进、凡事请旨或先斩后奏"
              className="mt-1 block w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-3 py-1.5 text-sm outline-none focus:border-[var(--color-gold)]"
              disabled={disabled}
            />
          </label>

          <label className="block text-xs text-[var(--color-ink-soft)]">
            说话方式
            <textarea
              value={form.voice}
              onChange={(event) => setForm((prev) => ({ ...prev, voice: event.target.value }))}
              maxLength={PERSONA_LIMITS.voice}
              rows={2}
              placeholder="措辞与语气"
              className="mt-1 block w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-3 py-1.5 text-sm outline-none focus:border-[var(--color-gold)]"
              disabled={disabled}
            />
          </label>

          <label className="block text-xs text-[var(--color-ink-soft)]">
            自称
            <input
              value={form.selfRef}
              onChange={(event) => setForm((prev) => ({ ...prev, selfRef: event.target.value }))}
              maxLength={PERSONA_LIMITS.selfRef}
              placeholder="对皇上怎么称呼自己，如：臣、臣妾、微臣"
              className="mt-1 block w-full max-w-xs border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-3 py-1.5 text-sm outline-none focus:border-[var(--color-gold)]"
              disabled={disabled}
            />
          </label>

          <div className="text-xs text-[var(--color-ink-soft)]">
            <div className="flex items-center justify-between">
              <span>示例对话（最多 {PERSONA_LIMITS.examplesMax} 组）</span>
              <button
                type="button"
                onClick={addExample}
                disabled={disabled || form.examples.length >= PERSONA_LIMITS.examplesMax}
                className="border border-[var(--color-gold)]/40 px-2 py-0.5 text-xs hover:border-[var(--color-gold)] disabled:opacity-40"
              >
                加一组
              </button>
            </div>
            {form.examples.length === 0 ? (
              <p className="mt-1 text-[var(--color-ink-soft)]/80">（没有示例对话）</p>
            ) : (
              <ul className="mt-1 space-y-2">
                {form.examples.map((example, index) => (
                  <li key={`example-${index}`} className="flex items-start gap-2">
                    <textarea
                      value={example}
                      onChange={(event) => setExample(index, event.target.value)}
                      maxLength={PERSONA_LIMITS.example}
                      rows={2}
                      placeholder={`示例 ${index + 1}`}
                      className="block w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-3 py-1.5 text-sm outline-none focus:border-[var(--color-gold)]"
                      disabled={disabled}
                    />
                    <button
                      type="button"
                      onClick={() => removeExample(index)}
                      disabled={disabled}
                      className="mt-1 border border-[var(--color-ink-soft)]/30 px-2 py-0.5 text-xs hover:border-[var(--color-cinnabar)] disabled:opacity-40"
                    >
                      删除
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {error && (
        <p className="border-l-2 border-[var(--color-cinnabar)] pl-3 text-sm text-[var(--color-cinnabar)]">{error}</p>
      )}
      {message && <p className="text-xs text-[var(--color-gold)]">{message}</p>}

      <footer className="flex flex-wrap gap-2 pt-1">
        <button
          type="button"
          onClick={() => void save()}
          disabled={disabled}
          className="border border-[var(--color-cinnabar)]/60 bg-[var(--color-cinnabar)]/90 px-4 py-1.5 text-sm text-[var(--color-paper)] disabled:opacity-40"
        >
          {saving ? "保存中…" : "保存"}
        </button>
        <button
          type="button"
          onClick={() => void reset()}
          disabled={disabled || !customized}
          className="border border-[var(--color-gold)]/40 px-4 py-1.5 text-sm hover:border-[var(--color-gold)] disabled:opacity-40"
        >
          恢复默认
        </button>
      </footer>
    </section>
  );
}
