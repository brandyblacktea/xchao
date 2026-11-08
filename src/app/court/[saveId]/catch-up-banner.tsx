"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

import {
  CATCH_UP_STALL_ERROR_MSG,
  CATCH_UP_WARNING_SKIP,
  CATCH_UP_WARNING_UNDO,
  formatCatchUpBannerText,
  formatCatchUpCappedNotice,
  formatCatchUpComplete,
  formatCatchUpProgress,
  MAX_CATCH_UP_ITERATIONS,
  shouldShowCatchUpBanner,
  type AdvanceModeView,
  type CatchUpExecutionData,
  type CatchUpPlanData,
} from "@/lib/advance/ui";

/**
 * 朝堂首页「天时补算横幅」（T05 C⑯）。
 *
 * 规则：
 * 1. 进朝堂首页先查 GET /advance-mode；只有 canCatchUp === true 时，才调 GET /catch-up；
 * 2. pendingSlots === 0 时不显示横幅（绝不挂“已是最新”的空横幅）；
 * 3. pendingSlots > 0 时显示醒目横幅；
 * 4. 必须有“确认补算”按钮，绝不能静默自动补算；
 * 5. 必须声明 3 点：
 *    ① 补算之后不能再收回成命；
 *    ② 遇到未决的旨意时，补算可能比预计少推一旬；
 *    ③ 若 capped === true，提示“超过 90 旬的部分已放弃，只补最近的 X 旬（已略去 Y 天）”；
 * 6. 多步循环：POST /catch-up（空 body {}）。若 done === false，自动循环调 POST 直至 done === true，
 *    实时显示进度“已补算 X 旬，还剩 Y 旬”；
 * 7. 防无限循环兜底：连续两次响应的 remainingXun 没有比上次减少时停止循环，提示“补算未能继续推进，请稍后重试”，
 *    并保留已补算结果、按钮转为“继续补算”；同时设置 100 次迭代上限；
 * 8. 中途失败保留已推进旬数，并允许重试；全部完成后 router.refresh() 刷新朝堂并提示“已补算 X 旬”。
 */
export function CatchUpBanner({ saveId }: { saveId: string }) {
  const router = useRouter();

  const [advanceMode, setAdvanceMode] = useState<AdvanceModeView | null>(null);
  const [plan, setPlan] = useState<CatchUpPlanData | null>(null);

  const [busy, setBusy] = useState(false);
  const [accumulatedXun, setAccumulatedXun] = useState(0);
  const [progress, setProgress] = useState<{ advancedXun: number; remainingXun: number } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    let active = true;

    async function loadPlan() {
      try {
        const modeRes = await fetch(`/api/saves/${saveId}/advance-mode`);
        const modeBody = (await modeRes.json()) as { ok: boolean; data?: AdvanceModeView };
        if (!modeRes.ok || !modeBody.ok || !modeBody.data) return;

        if (!active) return;
        setAdvanceMode(modeBody.data);

        // 严格遵循：只有 canCatchUp 为真时才去读取补算计划
        if (!modeBody.data.canCatchUp) return;

        const catchUpRes = await fetch(`/api/saves/${saveId}/catch-up`);
        const catchUpBody = (await catchUpRes.json()) as { ok: boolean; data?: CatchUpPlanData };
        if (!catchUpRes.ok || !catchUpBody.ok || !catchUpBody.data) return;

        if (!active) return;
        if (catchUpBody.data.pendingSlots > 0) {
          setPlan(catchUpBody.data);
        }
      } catch {
        // 网络或解析异常静默处理，不阻塞主页面
      }
    }

    void loadPlan();

    return () => {
      active = false;
    };
  }, [saveId]);

  async function handleConfirmCatchUp(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);

    let currentAdvancedXun = accumulatedXun;
    let iterations = 0;
    let previousRemainingXun: number | null = null;

    try {
      while (true) {
        iterations++;
        if (iterations > MAX_CATCH_UP_ITERATIONS) {
          throw new Error(CATCH_UP_STALL_ERROR_MSG);
        }

        const res = await fetch(`/api/saves/${saveId}/catch-up`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
          },
          body: JSON.stringify({}),
        });

        const body = (await res.json()) as {
          ok: boolean;
          data?: CatchUpExecutionData;
          error?: string;
          message?: string;
        };

        if (!res.ok || !body.ok || !body.data) {
          throw new Error(body.error ?? body.message ?? "补算执行失败");
        }

        const result = body.data;
        currentAdvancedXun += result.advancedXun;
        setAccumulatedXun(currentAdvancedXun);
        setProgress({
          advancedXun: currentAdvancedXun,
          remainingXun: result.remainingXun,
        });

        if (result.done) {
          setNotice(formatCatchUpComplete(currentAdvancedXun));
          setPlan(null);
          router.refresh();
          break;
        }

        // 连续两次响应的 remainingXun 没有比上次减少时停止循环
        if (previousRemainingXun !== null && result.remainingXun >= previousRemainingXun) {
          throw new Error(CATCH_UP_STALL_ERROR_MSG);
        }
        previousRemainingXun = result.remainingXun;
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  // 成功完成提示
  if (notice) {
    return (
      <aside
        role="status"
        data-testid="catch-up-success"
        className="mt-4 border border-[var(--color-gold)]/60 bg-[var(--color-gold)]/10 px-4 py-2.5 text-xs text-[var(--color-gold)]"
      >
        <div className="flex items-center justify-between">
          <span>{notice}，朝堂世界状态已刷新。</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-[var(--color-ink-soft)] hover:underline"
          >
            关闭
          </button>
        </div>
      </aside>
    );
  }

  if (dismissed || !shouldShowCatchUpBanner(advanceMode, plan) || !plan) {
    return null;
  }

  return (
    <aside
      role="region"
      aria-label="天时补算"
      data-testid="catch-up-banner"
      className="mt-4 border-2 border-[var(--color-gold)]/60 bg-[var(--color-gold)]/10 p-4 text-sm shadow-sm"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-2 max-w-2xl">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-[var(--color-gold)]">【天时补算】</span>
            <span
              data-testid="catch-up-banner-text"
              className="font-medium text-[var(--color-ink)]"
            >
              {formatCatchUpBannerText(plan)}
            </span>
          </div>

          {plan.capped && (
            <p
              data-testid="catch-up-capped-notice"
              className="text-xs text-[var(--color-cinnabar)]"
            >
              {formatCatchUpCappedNotice(plan)}
            </p>
          )}

          <ul
            data-testid="catch-up-warnings"
            className="space-y-1 text-xs text-[var(--color-ink-soft)]"
          >
            <li className="flex items-center gap-1.5">
              <span>①</span>
              <span>{CATCH_UP_WARNING_UNDO}</span>
            </li>
            <li className="flex items-center gap-1.5">
              <span>②</span>
              <span>{CATCH_UP_WARNING_SKIP}</span>
            </li>
          </ul>

          {progress && (
            <p
              data-testid="catch-up-progress"
              className="text-xs font-medium text-[var(--color-gold)]"
            >
              {formatCatchUpProgress(progress.advancedXun, progress.remainingXun)}
            </p>
          )}

          {error && (
            <p
              role="alert"
              data-testid="catch-up-error"
              className="border-l-2 border-[var(--color-cinnabar)] pl-2 text-xs text-[var(--color-cinnabar)]"
            >
              {error}
            </p>
          )}
        </div>

        <div className="flex items-center gap-2.5 shrink-0 pt-1">
          <button
            type="button"
            onClick={() => void handleConfirmCatchUp()}
            disabled={busy}
            data-testid="catch-up-confirm"
            className="border border-[var(--color-gold)] bg-[var(--color-gold)]/30 px-3.5 py-1.5 text-xs font-semibold text-[var(--color-ink)] transition-colors hover:bg-[var(--color-gold)]/40 disabled:opacity-50"
          >
            {busy ? "补算中…" : error ? "继续补算" : "确认补算"}
          </button>
          {!busy && (
            <button
              type="button"
              onClick={() => setDismissed(true)}
              data-testid="catch-up-dismiss"
              className="text-xs text-[var(--color-ink-soft)] hover:underline"
            >
              稍后
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
