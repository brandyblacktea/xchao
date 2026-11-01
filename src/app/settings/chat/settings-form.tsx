"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * 对话设置表单（SPEC §4.9）。
 *
 * 三个单选组：篇幅、记忆条数、用词；另有单聊「导演提示」开关与触发间隔
 * （SPEC §4.9 第 1、7 条）。保存后提示。所有控件字号 ≥ 16px
 * （手机端避免 iOS 自动放大页面）。
 */

interface SettingsPayload {
  length: "简短" | "适中" | "详尽";
  historyLimit: 12 | 24 | 40;
  tone: "稳重" | "平衡" | "多变";
  directorEnabled: boolean;
  directorEveryN: number;
  defaults: {
    length: string;
    historyLimit: number;
    tone: string;
    directorEnabled: boolean;
    directorEveryN: number;
  };
  toneTemperature: Record<"稳重" | "平衡" | "多变", number>;
  options: {
    lengths: string[];
    historyLimits: number[];
    tones: string[];
    everyN: number[];
    everyNRange: { min: number; max: number };
  };
}

const LENGTH_HINTS: Record<string, string> = {
  简短: "一两句，点到为止",
  适中: "两到四句，约 150 字以内；问到正事时说清看法与理由",
  详尽: "四到八句，约 300 字以内；可分析利弊、举出依据",
};

const TONE_HINTS: Record<string, string> = {
  稳重: "温度 0.5，更收敛",
  平衡: "温度 0.7，默认",
  多变: "温度 0.9，更活泼",
};

export function ChatSettingsForm() {
  const [form, setForm] = useState<SettingsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch("/api/settings/chat", { cache: "no-store", signal });
      const body = (await response.json()) as { ok: boolean; data?: SettingsPayload; error?: string };
      if (signal?.aborted) return;
      if (!body.ok || !body.data) throw new Error(body.error ?? "读取对话设置失败");
      setForm(body.data);
    } catch (err) {
      if (signal?.aborted) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function save(): Promise<void> {
    if (!form) return;
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      const response = await fetch("/api/settings/chat", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          length: form.length,
          historyLimit: form.historyLimit,
          tone: form.tone,
          directorEnabled: form.directorEnabled,
          directorEveryN: form.directorEveryN,
        }),
      });
      const body = (await response.json()) as { ok: boolean; data?: SettingsPayload; error?: string };
      if (!response.ok || !body.ok || !body.data) {
        throw new Error(body.error ?? `保存对话设置失败（HTTP ${response.status}）`);
      }
      setForm(body.data);
      setMessage("已保存：从下一句对话起生效（单聊与会议都按此设置）。");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  if (loading) return <p className="text-base text-[var(--color-ink-soft)]">读取对话设置…</p>;
  if (!form) {
    return (
      <div className="space-y-3">
        {error && (
          <p className="border-l-2 border-[var(--color-cinnabar)] pl-3 text-base text-[var(--color-cinnabar)]">
            {error}
          </p>
        )}
        <button
          type="button"
          onClick={() => void load()}
          className="border border-[var(--color-gold)]/40 px-4 py-1.5 text-base hover:border-[var(--color-gold)]"
        >
          重试
        </button>
      </div>
    );
  }

  const disabled = saving;

  return (
    <form
      className="space-y-8"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <fieldset className="space-y-3">
        <legend className="text-base font-medium tracking-widest text-[var(--color-gold)]">篇幅</legend>
        {form.options.lengths.map((option) => (
          <label key={option} className="flex items-start gap-3 text-base">
            <input
              type="radio"
              name="length"
              value={option}
              checked={form.length === option}
              onChange={() => setForm((prev) => (prev ? { ...prev, length: option as SettingsPayload["length"] } : prev))}
              disabled={disabled}
              className="mt-1"
            />
            <span>
              <span className="font-medium">{option}</span>
              {option === form.defaults.length ? <span className="text-[var(--color-ink-soft)]">（默认）</span> : null}
              <span className="mt-0.5 block text-sm text-[var(--color-ink-soft)]">
                {LENGTH_HINTS[option] ?? ""}
              </span>
            </span>
          </label>
        ))}
        <p className="text-sm text-[var(--color-ink-soft)]">
          会议发言按比单聊低一档执行（详尽→适中、适中→简短、简短不变），因为一轮有多人发言。
        </p>
      </fieldset>

      <fieldset className="space-y-3">
        <legend className="text-base font-medium tracking-widest text-[var(--color-gold)]">记忆</legend>
        <p className="text-sm text-[var(--color-ink-soft)]">每次对话带最近多少条消息。条数越多，每次调用模型越贵。</p>
        {form.options.historyLimits.map((option) => (
          <label key={option} className="flex items-center gap-3 text-base">
            <input
              type="radio"
              name="historyLimit"
              value={option}
              checked={form.historyLimit === option}
              onChange={() => setForm((prev) => (prev ? { ...prev, historyLimit: option as SettingsPayload["historyLimit"] } : prev))}
              disabled={disabled}
            />
            <span>
              最近 {option} 条
              {option === form.defaults.historyLimit ? <span className="text-[var(--color-ink-soft)]">（默认）</span> : null}
            </span>
          </label>
        ))}
      </fieldset>

      <fieldset className="space-y-3">
        <legend className="text-base font-medium tracking-widest text-[var(--color-gold)]">用词</legend>
        {form.options.tones.map((option) => (
          <label key={option} className="flex items-start gap-3 text-base">
            <input
              type="radio"
              name="tone"
              value={option}
              checked={form.tone === option}
              onChange={() => setForm((prev) => (prev ? { ...prev, tone: option as SettingsPayload["tone"] } : prev))}
              disabled={disabled}
              className="mt-1"
            />
            <span>
              <span className="font-medium">{option}</span>
              {option === form.defaults.tone ? <span className="text-[var(--color-ink-soft)]">（默认）</span> : null}
              <span className="mt-0.5 block text-sm text-[var(--color-ink-soft)]">
                {TONE_HINTS[option] ?? ""}
              </span>
            </span>
          </label>
        ))}
      </fieldset>

      <fieldset className="space-y-3">
        <legend className="text-base font-medium tracking-widest text-[var(--color-gold)]">导演提示</legend>
        <p className="text-sm text-[var(--color-ink-soft)]">
          单聊里隔一段对话让模型旁观一次，写出一条玩家看不到的旁白提示，下一轮悄悄交给角色参考，让对话有起伏。
          提示不写进聊天记录、不改世界、不推进回合；每场单聊同时最多一条未使用提示。
        </p>
        <label className="flex items-start gap-3 text-base">
          <input
            type="checkbox"
            name="directorEnabled"
            checked={form.directorEnabled}
            onChange={(event) => {
              const checked = event.target.checked;
              setForm((prev) => (prev ? { ...prev, directorEnabled: checked } : prev));
            }}
            disabled={disabled}
            className="mt-1"
          />
          <span>
            <span className="font-medium">开启导演提示</span>
            {form.defaults.directorEnabled ? (
              <span className="text-[var(--color-ink-soft)]">（默认）</span>
            ) : null}
            <span className="mt-0.5 block text-sm text-[var(--color-ink-soft)]">
              关掉后不触发、不调用模型；尚未使用的提示会作废。此功能默认开，可用较便宜的模型。
            </span>
          </span>
        </label>
        <div className="text-base">
          <label className="flex flex-wrap items-center gap-2">
            <span className="font-medium">触发间隔</span>
            <span>每满</span>
            <select
              aria-label="导演提示触发间隔"
              value={form.directorEveryN}
              onChange={(event) => {
                const next = Number(event.target.value);
                setForm((prev) => (prev ? { ...prev, directorEveryN: next } : prev));
              }}
              disabled={disabled || !form.directorEnabled}
              className="border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1 text-base outline-none focus:border-[var(--color-gold)] disabled:opacity-40"
            >
              {form.options.everyN.map((option) => (
                <option key={option} value={option}>
                  {option} 轮
                </option>
              ))}
            </select>
            <span>触发一次</span>
            {form.directorEveryN === form.defaults.directorEveryN ? (
              <span className="text-[var(--color-ink-soft)]">（默认 8 轮）</span>
            ) : null}
          </label>
          <p className="mt-1 text-sm text-[var(--color-ink-soft)]">
            范围 {form.options.everyNRange.min}–{form.options.everyNRange.max} 轮；玩家连续三轮回复不足
            8 个字时视为停滞，会提前触发一次（仍受「最多一条未用提示」约束）。
          </p>
        </div>
      </fieldset>

      <p className="border-l-2 border-[var(--color-ink-soft)]/40 pl-3 text-sm leading-6 text-[var(--color-ink-soft)]">
        不可调整的规矩：铁律 1–3（不替皇上决定、不宣称已办成、不编造上下文没有的数字日期钱粮兵力）与内容尺度的两条底线（所有角色按成年人对待、不涉及未成年人；不影射现实政治人物）不开放调整，
        因为数值与事实只能由引擎结算，对话不能越权自行宣告。
      </p>

      {error && (
        <p className="border-l-2 border-[var(--color-cinnabar)] pl-3 text-base text-[var(--color-cinnabar)]">{error}</p>
      )}
      {message && <p className="text-base text-[var(--color-gold)]">{message}</p>}

      <button
        type="submit"
        disabled={disabled}
        className="border border-[var(--color-cinnabar)]/60 bg-[var(--color-cinnabar)]/90 px-4 py-1.5 text-base text-[var(--color-paper)] disabled:opacity-40"
      >
        {saving ? "保存中…" : "保存"}
      </button>
    </form>
  );
}
