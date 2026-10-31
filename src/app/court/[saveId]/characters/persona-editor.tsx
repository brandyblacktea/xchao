"use client";

import { useCallback, useEffect, useRef, useState } from "react";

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
  scale: string | null;
  scaleNote: string | null;
  customized: boolean;
  updatedAt: string | null;
  defaults: {
    persona: string | null;
    conduct: string | null;
    voice: string | null;
    selfRef: string | null;
    examples: string[];
    scale: string | null;
    scaleNote: string | null;
  };
}

interface Props {
  saveId: string;
  /** 稳定人物 ID 或旧姓名（接口都接受） */
  characterId: string;
}

/** 生成请求的幂等键：优先 UUID，老浏览器退化为时间戳+随机串（≤64 字符）。 */
function newIdempotencyKey(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  return uuid ?? `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

const EMPTY_FORM = {
  persona: "",
  conduct: "",
  voice: "",
  selfRef: "",
  examples: [] as string[],
  scale: null as string | null,
  scaleNote: "",
};

/** 四档内容尺度（SPEC §3.7／§4.9）。 */
const SCALE_OPTIONS = ["庄重", "含蓄", "亲密", "自定义"] as const;
const SCALE_HINTS: Record<string, string> = {
  庄重: "只谈公事与礼节，不涉私情，不调情",
  含蓄: "默认；可以暧昧、调情，表达含蓄委婉，不露骨",
  亲密: "可以明确表达爱慕与亲昵，可以暗示情事；情事一笔带过、淡出",
  自定义: "用一段话描述该角色的尺度（不超过 300 字）",
};

export function PersonaEditor({ saveId, characterId }: Props) {
  const [form, setForm] = useState(EMPTY_FORM);
  const [customized, setCustomized] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  // 「一句话生成」：只生成 persona/conduct 两段草稿，采用前不改表单。
  const [brief, setBrief] = useState("");
  const [generating, setGenerating] = useState(false);
  const [draft, setDraft] = useState<{ persona: string; conduct: string } | null>(null);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [needModelConfig, setNeedModelConfig] = useState(false);
  const [generateNotice, setGenerateNotice] = useState<string | null>(null);
  const generateSeq = useRef(0);
  const generateAbort = useRef<AbortController | null>(null);
  const lastGenerate = useRef<{ key: string; brief: string } | null>(null);
  const generatingRef = useRef(false);

  const url = `/api/saves/${encodeURIComponent(saveId)}/characters/${encodeURIComponent(characterId)}/persona`;
  const generateUrl = `${url}/generate`;

  // 卸载时中止在途生成，避免迟到回包改到已关闭的编辑器。
  useEffect(() => {
    return () => {
      generateSeq.current += 1;
      generateAbort.current?.abort();
    };
  }, []);

  // 切换人物/存档时组件可能被复用而不重新挂载：必须主动中止旧请求、清预览。
  useEffect(() => {
    generateSeq.current += 1;
    generateAbort.current?.abort();
    generateAbort.current = null;
    lastGenerate.current = null;
    generatingRef.current = false;
    setBrief("");
    setGenerating(false);
    setDraft(null);
    setGenerateError(null);
    setNeedModelConfig(false);
    setGenerateNotice(null);
  }, [url]);

  /** 取消预览/在途请求：先递增序号并 abort，旧回包到达时会被丢弃。 */
  function clearGenerated(): void {
    generateSeq.current += 1;
    generateAbort.current?.abort();
    generateAbort.current = null;
    setGenerating(false);
    generatingRef.current = false;
    setDraft(null);
    setGenerateError(null);
    setNeedModelConfig(false);
    setGenerateNotice(null);
  }

  const applyPayload = useCallback((data: PersonaPayload) => {
    setForm({
      persona: data.persona ?? "",
      conduct: data.conduct ?? "",
      voice: data.voice ?? "",
      selfRef: data.selfRef ?? "",
      examples: data.examples.length > 0 ? data.examples : [],
      scale: data.scale,
      scaleNote: data.scaleNote ?? "",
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

  async function generateDraft(retry = false): Promise<void> {
    // 同步闸：state 更新是异步的，快速连点仍可能进两次，这里直接挡住。
    if (generatingRef.current) return;
    generatingRef.current = true;
    const text = brief.trim();
    if (text.length === 0 || text.length > PERSONA_LIMITS.brief) {
      setGenerateError(
        text.length === 0 ? "请用一句话描述角色" : `描述最多 ${PERSONA_LIMITS.brief} 字`,
      );
      setNeedModelConfig(false);
      generatingRef.current = false;
      return;
    }
    // 网络重试复用同一个键；改了描述或点「重新生成」则换新键。
    if (!retry || !lastGenerate.current || lastGenerate.current.brief !== text) {
      lastGenerate.current = { key: newIdempotencyKey(), brief: text };
    }
    const key = lastGenerate.current.key;
    const seq = generateSeq.current + 1;
    generateSeq.current = seq;
    generateAbort.current?.abort();
    const controller = new AbortController();
    generateAbort.current = controller;
    setGenerating(true);
    setDraft(null);
    setGenerateError(null);
    setNeedModelConfig(false);
    setGenerateNotice(null);

    try {
      const response = await fetch(generateUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": key,
        },
        body: JSON.stringify({ brief: text }),
        signal: controller.signal,
      });
      const body = (await response.json()) as {
        ok: boolean;
        code?: number;
        data?: { persona: string; conduct: string; replayed?: boolean; reason?: string };
        error?: string;
      };
      // 后发先至保护：只有本请求仍是最新一次生成时才允许改 UI。
      if (seq !== generateSeq.current || controller.signal.aborted) return;
      if (!response.ok || !body.ok || !body.data) {
        // 服务端只回稳定安全提示 + reason；这里不拼任何服务商原文。
        // 只有「未配置」引导去设置页，其它失败保留输入、给重试。
        const detail = body.error ?? "生成失败，请稍后重试";
        setGenerateError(detail);
        setNeedModelConfig(body.data?.reason === "not_configured");
        return;
      }
      setDraft({ persona: body.data.persona, conduct: body.data.conduct });
      setGenerateNotice(body.data.replayed ? "相同请求已回放上次生成结果。" : null);
    } catch (err) {
      if (seq !== generateSeq.current || controller.signal.aborted) return;
      setGenerateError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === generateSeq.current) setGenerating(false);
      if (seq === generateSeq.current) generatingRef.current = false;
    }
  }

  /** 采用草稿：只填 persona 与 conduct 两个编辑框，仍标为未保存。 */
  function adoptGenerated(): void {
    if (!draft) return;
    const adopted = draft;
    generateSeq.current += 1;
    generateAbort.current?.abort();
    setGenerating(false);
    setForm((prev) => ({ ...prev, persona: adopted.persona, conduct: adopted.conduct }));
    setDraft(null);
    setGenerateError(null);
    setNeedModelConfig(false);
    setGenerateNotice("已填入个性与行事风格；尚未保存，可继续修改后点「保存」。");
  }

  async function save(): Promise<void> {
    clearGenerated();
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
          scale: form.scale,
          scaleNote: form.scale === "自定义" ? form.scaleNote : null,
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
    clearGenerated();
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
          <div className="space-y-2 border border-[var(--color-gold)]/30 bg-[var(--color-paper)] p-3">
            <label className="block text-xs text-[var(--color-ink-soft)]">
              一句话生成个性与行事风格
              <textarea
                value={brief}
                onChange={(event) => {
                  setBrief(event.target.value);
                  clearGenerated();
                }}
                maxLength={PERSONA_LIMITS.brief}
                rows={2}
                placeholder="例如：外柔内刚，办事谨慎，但遇到不公会据理力争"
                className="mt-1 block w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-3 py-1.5 text-sm outline-none focus:border-[var(--color-gold)]"
                disabled={disabled || generating}
              />
            </label>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--color-ink-soft)]">
              <span>用一句话描述，生成后先预览；采用只填「个性」「行事风格」，仍要点「保存」才生效。</span>
              <span>{brief.length} / {PERSONA_LIMITS.brief}</span>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void generateDraft(false)}
                disabled={disabled || generating || brief.trim().length === 0}
                className="border border-[var(--color-gold)]/40 px-3 py-1.5 text-sm hover:border-[var(--color-gold)] disabled:opacity-40"
              >
                {generating ? "生成中…" : "一句话生成"}
              </button>
              {generating ? (
                <button
                  type="button"
                  onClick={clearGenerated}
                  className="border border-[var(--color-ink-soft)]/30 px-3 py-1.5 text-sm hover:border-[var(--color-cinnabar)]"
                >
                  取消
                </button>
              ) : null}
              {generateError && lastGenerate.current && !needModelConfig ? (
                <button
                  type="button"
                  onClick={() => void generateDraft(true)}
                  className="border border-[var(--color-gold)]/40 px-3 py-1.5 text-sm hover:border-[var(--color-gold)]"
                >
                  重试
                </button>
              ) : null}
            </div>
            {generateError && (
              <p role="alert" className="border-l-2 border-[var(--color-cinnabar)] pl-3 text-sm text-[var(--color-cinnabar)]">
                {generateError}
                {needModelConfig ? (
                  <>
                    {" "}
                    <a href="/settings/llm" className="underline hover:text-[var(--color-gold)]">
                      去配置角色对话模型
                    </a>
                  </>
                ) : null}
              </p>
            )}
            {generateNotice && <p className="text-xs text-[var(--color-gold)]">{generateNotice}</p>}
            {draft && (
              <div className="space-y-2 border-t border-[var(--color-gold)]/20 pt-2">
                <p className="text-xs font-medium tracking-widest text-[var(--color-gold)]">生成预览（未保存）</p>
                <div className="text-sm">
                  <p className="text-xs text-[var(--color-ink-soft)]">个性</p>
                  <p className="mt-0.5 whitespace-pre-wrap">{draft.persona}</p>
                </div>
                <div className="text-sm">
                  <p className="text-xs text-[var(--color-ink-soft)]">行事风格</p>
                  <p className="mt-0.5 whitespace-pre-wrap">{draft.conduct}</p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={adoptGenerated}
                    className="border border-[var(--color-cinnabar)]/60 bg-[var(--color-cinnabar)]/90 px-3 py-1.5 text-sm text-[var(--color-paper)]"
                  >
                    采用
                  </button>
                  <button
                    type="button"
                    onClick={clearGenerated}
                    className="border border-[var(--color-ink-soft)]/30 px-3 py-1.5 text-sm hover:border-[var(--color-gold)]"
                  >
                    取消预览
                  </button>
                </div>
              </div>
            )}
          </div>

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

          <fieldset className="space-y-2 text-xs text-[var(--color-ink-soft)]">
            <legend>尺度</legend>
            <p className="text-[var(--color-ink-soft)]/80">
              只影响情感与亲密表达，不改变铁律、不改任何数值。会议发言一律按含蓄封顶。
            </p>
            {SCALE_OPTIONS.map((option) => (
              <label key={option} className="flex items-start gap-2 text-sm">
                <input
                  type="radio"
                  name="scale"
                  value={option}
                  checked={(form.scale ?? "含蓄") === option}
                  onChange={() => setForm((prev) => ({ ...prev, scale: option }))}
                  disabled={disabled}
                  className="mt-1"
                />
                <span>
                  <span>{option}</span>
                  {SCALE_HINTS[option] ? (
                    <span className="ml-1 text-[var(--color-ink-soft)]/80">（{SCALE_HINTS[option]}）</span>
                  ) : null}
                </span>
              </label>
            ))}
            {form.scale === "自定义" ? (
              <div>
                <textarea
                  value={form.scaleNote}
                  onChange={(event) => setForm((prev) => ({ ...prev, scaleNote: event.target.value }))}
                  maxLength={PERSONA_LIMITS.scaleNote}
                  rows={3}
                  placeholder="例如：只在私下相处时亲昵，不当众失态；情感表达克制，不写露骨细节"
                  className="mt-1 block w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-3 py-1.5 text-sm outline-none focus:border-[var(--color-gold)]"
                  disabled={disabled}
                />
                <p className="mt-1 text-right text-xs text-[var(--color-ink-soft)]/80">
                  {form.scaleNote.length} / {PERSONA_LIMITS.scaleNote}
                </p>
              </div>
            ) : null}
            <p className="text-xs text-[var(--color-ink-soft)]/80">
              任何尺度都不能越过：所有角色一律按成年人对待、不涉及未成年人；不影射现实政治人物。
            </p>
          </fieldset>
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
