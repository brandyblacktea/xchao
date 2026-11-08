"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import {
  ADVANCE_MODE_OPTIONS,
  ADVANCE_PRESET_OPTIONS,
  advanceModeLabel,
  describeAdvanceModeError,
  formatAdvanceSpeed,
  newAdvanceModeKey,
  SLOTS_CADENCE_SELECT_PRESET_HINT,
  type AdvanceMode,
  type AdvanceModeView,
  type AdvancePreset,
} from "@/lib/advance/ui";

/**
 * 朝堂首页「推进方式设置」面板（T05 C⑯）。
 *
 * 规则：
 * 1. 3 档单选：关闭（off）/ 打开时补算（lazy）/ 后台自动（background）；
 * 2. 选 lazy / background 时允许选 3 个预设之一（每天 1 旬 / 每天 3 旬 / 隔天 1 旬）；
 * 3. 明确标明：“后台自动”需要定时任务，目前尚未启用，选了也不会在后台推进；“打开游戏时补算”不产生后台计算；
 * 4. 提交带 Idempotency-Key（严格 ≤ 64 字符，重试复用同一个键，表单变化或服务响应换新键）与 expectedVersion；
 * 5. 409 版本冲突提示「存档已变化，已刷新，请重试」并重新拉取视图；
 * 6. 409 slots 保护：cadence 为 slots 时不得自动代选预设；在明确点选预设之前禁用保存按钮并提示。
 */
export function AdvanceModePanel({ saveId }: { saveId: string }) {
  const router = useRouter();

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<AdvanceModeView | null>(null);

  const [selectedMode, setSelectedMode] = useState<AdvanceMode>("off");
  const [selectedPreset, setSelectedPreset] = useState<AdvancePreset | undefined>("每天 1 旬");

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const activeKeyRef = useRef<string | null>(null);

  const isSlotsCadenceMissingPreset =
    view?.cadence === "slots" && selectedMode !== "off" && !selectedPreset;

  async function fetchView(): Promise<AdvanceModeView | null> {
    try {
      const res = await fetch(`/api/saves/${saveId}/advance-mode`);
      const body = (await res.json()) as { ok: boolean; data?: AdvanceModeView; error?: string };
      if (body.ok && body.data) {
        setView(body.data);
        setSelectedMode(body.data.mode);
        // 如果原档是 slots，预设置空让用户明确选；如果是 day，根据参数反推预设
        if (body.data.cadence === "slots") {
          setSelectedPreset(undefined);
        } else if (body.data.xunPerTick === 3) {
          setSelectedPreset("每天 3 旬");
        } else if (body.data.everyDays === 2) {
          setSelectedPreset("隔天 1 旬");
        } else {
          setSelectedPreset("每天 1 旬");
        }
        activeKeyRef.current = null;
        return body.data;
      }
      return null;
    } catch {
      return null;
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void fetchView();
  }, [saveId]);

  async function handleSubmit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    if (isSlotsCadenceMissingPreset) {
      setError(SLOTS_CADENCE_SELECT_PRESET_HINT);
      return;
    }

    setBusy(true);
    setError(null);
    setNotice(null);

    if (!activeKeyRef.current) {
      activeKeyRef.current = newAdvanceModeKey();
    }
    const idempotencyKey = activeKeyRef.current;
    const body: {
      mode: AdvanceMode;
      preset?: AdvancePreset;
      expectedVersion?: number;
    } = {
      mode: selectedMode,
      expectedVersion: view?.version,
    };

    if (selectedMode !== "off" && selectedPreset) {
      body.preset = selectedPreset;
    }

    try {
      const res = await fetch(`/api/saves/${saveId}/advance-mode`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "idempotency-key": idempotencyKey,
        },
        body: JSON.stringify(body),
      });

      const resJson = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        data?: AdvanceModeView;
        error?: string;
        message?: string;
      };

      // 明确收到服务端响应（成功或 4xx/5xx 服务端错误），后续新操作使用新键
      activeKeyRef.current = null;

      if (!res.ok || !resJson.ok) {
        const rawErr = resJson.error ?? resJson.message ?? "设置保存失败";
        const formattedErr = describeAdvanceModeError(res.status, rawErr);
        setError(formattedErr);

        // 若是版本冲突，拉取最新视图刷新 version
        if (res.status === 409 && (rawErr.includes("版本不匹配") || rawErr.includes("VersionConflict"))) {
          await fetchView();
        }
        return;
      }

      const updated = resJson.data ?? view;
      if (updated) {
        setView(updated);
        setSelectedMode(updated.mode);
      }
      setNotice("设置已保存");
      router.refresh();
    } catch (err) {
      // 网络错误等异常保留 activeKeyRef.current，使得玩家点击重试时复用同一个键
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-label="推进方式设置"
      data-testid="advance-mode-panel"
      className="border border-[var(--color-gold)]/30 bg-[var(--color-gold)]/5 p-4 text-sm"
    >
      <div className="flex items-baseline justify-between gap-2 border-b border-[var(--color-gold)]/20 pb-2">
        <h2 className="text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">推进方式</h2>
        {view && (
          <span
            data-testid="advance-mode-current"
            className="text-xs text-[var(--color-gold)]"
          >
            当前：{advanceModeLabel(view.mode)} · {formatAdvanceSpeed(view)}
          </span>
        )}
      </div>

      {loading ? (
        <p className="mt-3 text-xs text-[var(--color-ink-soft)]">正在读取推进设置…</p>
      ) : (
        <form onSubmit={(e) => void handleSubmit(e)} className="mt-3 space-y-4">
          {/* 三档推进方式单选 */}
          <div className="space-y-2.5">
            {ADVANCE_MODE_OPTIONS.map((opt) => (
              <label
                key={opt.mode}
                className="flex items-start gap-2.5 cursor-pointer text-xs"
              >
                <input
                  type="radio"
                  name="advance-mode"
                  value={opt.mode}
                  checked={selectedMode === opt.mode}
                  onChange={() => {
                    setSelectedMode(opt.mode);
                    activeKeyRef.current = null;
                    if (opt.mode !== "off" && !selectedPreset && view?.cadence !== "slots") {
                      setSelectedPreset("每天 1 旬");
                    }
                  }}
                  disabled={busy}
                  data-testid={`advance-mode-radio-${opt.mode}`}
                  className="mt-0.5"
                />
                <div className="space-y-0.5">
                  <span className="font-medium text-[var(--color-ink)]">{opt.label}</span>
                  <p className="text-[11px] text-[var(--color-ink-soft)] leading-normal">{opt.hint}</p>
                </div>
              </label>
            ))}
          </div>

          {/* 节律预设选择（非 off 时激活） */}
          {selectedMode !== "off" && (
            <div className="border-t border-[var(--color-gold)]/20 pt-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-[var(--color-ink-soft)]">推进节律</span>
                {view?.cadence === "slots" && !selectedPreset && (
                  <span
                    data-testid="advance-mode-slots-hint"
                    className="text-[11px] text-[var(--color-cinnabar)]"
                  >
                    {SLOTS_CADENCE_SELECT_PRESET_HINT}
                  </span>
                )}
              </div>
              <div className="grid grid-cols-3 gap-2">
                {ADVANCE_PRESET_OPTIONS.map((p) => (
                  <button
                    key={p.preset}
                    type="button"
                    onClick={() => {
                      setSelectedPreset(p.preset);
                      activeKeyRef.current = null;
                    }}
                    disabled={busy}
                    data-testid={`advance-preset-radio-${p.preset}`}
                    className={`border px-2 py-1.5 text-xs text-center transition-colors ${
                      selectedPreset === p.preset
                        ? "border-[var(--color-gold)] bg-[var(--color-gold)]/20 text-[var(--color-ink)] font-medium"
                        : "border-[var(--color-ink-soft)]/30 text-[var(--color-ink-soft)] hover:border-[var(--color-gold)]/50"
                    }`}
                  >
                    <div>{p.label}</div>
                    <div className="text-[10px] text-[var(--color-ink-soft)] mt-0.5">{p.hint}</div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {error && (
            <p
              role="alert"
              data-testid="advance-mode-error"
              className="border-l-2 border-[var(--color-cinnabar)] pl-2 text-xs text-[var(--color-cinnabar)]"
            >
              {error}
            </p>
          )}

          {notice && (
            <p
              data-testid="advance-mode-notice"
              className="border-l-2 border-[var(--color-gold)] pl-2 text-xs text-[var(--color-gold)]"
            >
              {notice}
            </p>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="submit"
              disabled={busy || loading || isSlotsCadenceMissingPreset}
              data-testid="advance-mode-submit"
              className="border border-[var(--color-gold)] bg-[var(--color-gold)]/10 px-3 py-1.5 text-xs font-medium text-[var(--color-ink)] hover:bg-[var(--color-gold)]/20 disabled:opacity-50"
            >
              {busy ? "保存中…" : "保存设置"}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
