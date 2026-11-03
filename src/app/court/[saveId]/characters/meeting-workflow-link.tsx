"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type {
  MeetingWorkflowActionData,
  MeetingWorkflowLinkData,
  MeetingWorkflowStatus,
  ResolutionDraftData,
} from "./meeting-types";

/**
 * 会议 → 拟旨流转（T07-P2，B 线独立 UI）。
 *
 * 本组件**不直接发请求**：`workflowLinks` 是 A 的只读投影 DTO，按钮只调用
 * 父层注入的回调。A 的 workflow API/DTO 未确认或未合并时，页面不得把它当作
 * 已接通；也不在此推导服务端可用动作、执行资格或状态机。
 *
 * 硬约束：
 * - 原决议正文始终保留，不因状态变化被覆盖；
 * - rejected 不提供原样重交，只给“修订后重提”；withdrawn 可重新提交；
 * - voided 不给任何重启/恢复入口；
 * - drafter approved 只显示“等待用印/传达，尚未执行”，不显示执行按钮；
 * - 纪要/建议/交拟旨都不是批准；
 * - 修订说明按 (save, meeting, resolution) 存 sessionStorage，冲突/失败不丢。
 */

const STATUS_LABEL: Record<MeetingWorkflowStatus, string> = {
  draft: "已交拟旨（草稿）",
  awaiting_drafter: "已交拟旨，等待拟旨人拟稿",
  awaiting_review: "待御览（尚未批准）",
  approved: "已批准",
  awaiting_seal: "已准行，待用印（尚未执行）",
  rejected: "已驳回；不能原样重交",
  withdrawn: "已撤回；可重新提交",
  voided: "已作废；禁止重启执行",
  executed: "已执行（历史）",
};

const ROUTE_LABEL: Record<string, string> = {
  fast: "fast（简单拨款快捷路径）",
  drafter: "drafter（拟旨）",
};

export interface MeetingWorkflowLinkProps {
  /** 当前登录用户；用于本地修订说明按 user/save/meeting/resolution 隔离。 */
  userId: string;
  saveId: string;
  meetingId: string;
  resolution: ResolutionDraftData;
  /** A 返回的投影；undefined 表示接口未接入，不渲染动作。 */
  link?: MeetingWorkflowLinkData | null;
  /** 父层正在提交/刷新时禁用按钮，防止重复点击。 */
  busy?: boolean;
  onSubmit?: (input: { resolutionId: string; expectedRevision: number }) => void | Promise<void>;
  onResubmit?: (input: {
    resolutionId: string;
    predecessorWorkflowId: string;
    note: string;
    expectedRevision: number;
  }) => void | Promise<void>;
  onRefresh?: () => void;
}

function actionLabel(action: MeetingWorkflowActionData, status: MeetingWorkflowStatus | null): string {
  if (action.kind === "submit") return "交拟旨（送审，尚未批准）";
  if (status === "rejected") return "修订后重提（新版本送审）";
  return "重新提交（新版本送审）";
}

function statusLine(workflow: MeetingWorkflowLinkData["workflow"]): string {
  if (!workflow) return "尚未交拟旨；纪要与建议都不是批准。";
  if (workflow.status === "approved" || workflow.status === "awaiting_seal") {
    return workflow.routeMode === "drafter"
      ? "已批准；等待后续用印/传达，尚未执行。"
      : "已批准（fast 路径）；本面板不提供执行入口。";
  }
  return STATUS_LABEL[workflow.status];
}

export function MeetingWorkflowLink({
  userId,
  saveId,
  meetingId,
  resolution,
  link,
  busy = false,
  onSubmit,
  onResubmit,
  onRefresh,
}: MeetingWorkflowLinkProps) {
  const identity = `${userId}\u0000${saveId}\u0000${meetingId}\u0000${resolution.id}`;
  const storageKey = `xchao-meeting-workflow-note:${userId}:${saveId}:${meetingId}:${resolution.id}`;
  const identityRef = useRef(identity);
  identityRef.current = identity;
  /** R3：identity 相同时 A→B→A 仍须靠切换代次区分；配合操作序号与实例代次丢弃旧回包。 */
  const scopeEpochRef = useRef(0);
  const scopeKeyRef = useRef(identity);
  if (scopeKeyRef.current !== identity) {
    scopeKeyRef.current = identity;
    scopeEpochRef.current += 1;
  }
  const instanceRef = useRef(0);
  const actionSeqRef = useRef(0);
  useEffect(() => {
    instanceRef.current += 1;
    return () => {
      instanceRef.current += 1;
      actionSeqRef.current += 1;
    };
  }, []);
  const actionGuard = useCallback((captured: {
    identity: string;
    epoch: number;
    instance: number;
    seq: number;
  }): boolean => {
    return identityRef.current === captured.identity
      && scopeEpochRef.current === captured.epoch
      && instanceRef.current === captured.instance
      && actionSeqRef.current === captured.seq;
  }, []);
  /**
   * note 以“它属于哪个 identity”一起存。切换会议/存档/用户/决议时，
   * 在读取新 key 完成前 hydrated=false：不显示旧稿、不写入新 key。
   */
  const [noteState, setNoteState] = useState<{ key: string; note: string }>({ key: "", note: "" });
  const [storageWarning, setStorageWarning] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [staleSuccessNotice, setStaleSuccessNotice] = useState<string | null>(null);
  const hydrated = noteState.key === identity;
  const note = hydrated ? noteState.note : "";

  useEffect(() => {
    let cancelled = false;
    setStorageWarning(null);
    let value = "";
    try {
      value = sessionStorage.getItem(storageKey) ?? "";
    } catch {
      if (!cancelled) {
        setStorageWarning("本地存储不可用：修订说明仍保留在本页内存；切换会议/关闭页面后会丢失，请先复制。");
      }
    }
    if (!cancelled) setNoteState({ key: identity, note: value });
    return () => {
      cancelled = true;
    };
  }, [identity, storageKey]);

  useEffect(() => {
    if (!hydrated) return;
    try {
      if (note) sessionStorage.setItem(storageKey, note);
      else sessionStorage.removeItem(storageKey);
    } catch {
      // 写入失败不回滚内存内容；明确提示用户尚未保存。
      setStorageWarning("本地存储写入失败（可能已满或被禁用）：修订说明尚未保存，请先复制。");
    }
  }, [storageKey, note, hydrated]);

  useEffect(() => {
    // 切换 identity 时清掉旧动作状态；旧异步回包由 actionGuard 丢弃。
    actionSeqRef.current += 1;
    setPending(false);
    setError(null);
    setStaleSuccessNotice(null);
  }, [identity]);

  const workflow = link?.workflow ?? null;
  const status = workflow?.status ?? null;
  const conflict = workflow?.conflict ?? null;
  const actions = link?.actions ?? [];
  const isVoided = status === "voided";
  const isExecuted = status === "executed";
  const canAct = hydrated && !busy && !pending && !conflict && !isVoided && !isExecuted;
  const showNote = status === "rejected" || status === "withdrawn" || actions.some((a) => a.kind === "resubmit");

  async function run(action: MeetingWorkflowActionData): Promise<void> {
    if (!canAct || !action.enabled || !hydrated) return;
    const captured = {
      identity,
      epoch: scopeEpochRef.current,
      instance: instanceRef.current,
      seq: ++actionSeqRef.current,
    };
    setPending(true);
    setError(null);
    setStaleSuccessNotice(null);
    try {
      if (action.kind === "submit") {
        await onSubmit?.({ resolutionId: resolution.id, expectedRevision: action.expectedRevision });
      } else {
        const predecessorWorkflowId = workflow?.predecessor?.workflowId ?? workflow?.id;
        if (!predecessorWorkflowId) {
          if (actionGuard(captured)) {
            setError("缺少前驱 workflow，无法重提；请重新读取会议。");
          }
          return;
        }
        await onResubmit?.({
          resolutionId: resolution.id,
          predecessorWorkflowId,
          note,
          expectedRevision: action.expectedRevision,
        });
      }
      /**
       * 真实接入时父层回调对应 A 的幂等写；若本回包已过期但服务端可能已成功，
       * 不得当作失败——提示用户重新读取确认（idempotency-key + 服务端 CAS）。
       */
      if (!actionGuard(captured)) {
        if (identityRef.current === captured.identity) {
          setStaleSuccessNotice("操作可能已在服务端完成，请点「重新读取」确认最新状态。");
        }
        return;
      }
    } catch (err) {
      if (actionGuard(captured)) {
        setError(err instanceof Error ? err.message : "提交失败，请重新读取后重试。");
      }
    } finally {
      if (actionGuard(captured)) setPending(false);
    }
  }

  return (
    <section
      aria-label={`拟旨流转：${resolution.title}`}
      className="mt-3 min-w-0 border border-[var(--color-gold)]/30 p-3 text-sm"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h5 className="font-medium">拟旨流转（交拟旨不等于批准）</h5>
        {onRefresh && (
          <button
            type="button"
            disabled={busy || pending}
            onClick={onRefresh}
            className="text-xs underline text-[var(--color-ink-soft)] disabled:opacity-40"
          >
            重新读取
          </button>
        )}
      </div>

      <div className="mt-2 min-w-0 space-y-1 text-xs text-[var(--color-ink-soft)]">
        <p className="break-words">
          来源：{link?.source.meetingTitle ?? "当前会议"} · 决议 {resolution.id} · 原决议版本 v{resolution.version}
        </p>
        {workflow && (
          <p className="break-words">
            workflow {workflow.id} · 版本 v{workflow.revision} · 来源版本 v{workflow.sourceResolutionVersion} ·{" "}
            {ROUTE_LABEL[workflow.routeMode] ?? workflow.routeMode}
          </p>
        )}
      </div>

      <p className="mt-2 break-words text-sm">{statusLine(workflow)}</p>
      {workflow?.execution.message && (
        <p className="mt-1 break-words text-xs text-[var(--color-ink-soft)]">{workflow.execution.message}</p>
      )}
      {workflow?.drafter && (
        <p className="mt-1 text-xs text-[var(--color-ink-soft)]">
          拟旨人：{workflow.drafter.name}{workflow.drafter.post ? `（${workflow.drafter.post}）` : ""}
        </p>
      )}
      {workflow?.predecessor && (
        <p className="mt-1 break-words text-xs text-[var(--color-ink-soft)]">
          前驱：workflow {workflow.predecessor.workflowId} · v{workflow.predecessor.revision} ·{" "}
          {STATUS_LABEL[workflow.predecessor.status] ?? workflow.predecessor.status} · 原决议版本 v
          {workflow.predecessor.resolutionVersion}
          {workflow.predecessor.reason ? ` · 原因：${workflow.predecessor.reason}` : ""}
        </p>
      )}

      {isVoided && (
        <p role="alert" className="mt-2 border-l-2 border-[var(--color-cinnabar)] pl-2 text-[var(--color-cinnabar)]">
          此 workflow 已作废，不能恢复旧执行资格，也不能重新提交。
        </p>
      )}
      {isExecuted && (
        <p className="mt-2 border-l-2 border-[var(--color-gold)] pl-2 text-[var(--color-ink-soft)]">
          该 workflow 已有历史执行记录；本面板不重放执行。
        </p>
      )}

      {conflict && (
        <div role="alert" className="mt-2 border-l-2 border-[var(--color-cinnabar)] pl-2 text-[var(--color-cinnabar)]">
          <p>会议或决议已变化，本次操作未提交：{conflict.message}</p>
          <p className="mt-1 text-xs">code={conflict.code}{conflict.currentRevision != null ? ` · 当前 v${conflict.currentRevision}` : ""}</p>
        </div>
      )}

      {showNote && !isVoided && !isExecuted && (
        <label className="mt-3 block text-sm">
          修订说明（仅本地保留，提交时交给服务端）
          <textarea
            value={note}
            onChange={(event) => {
              if (!hydrated) return;
              setNoteState({ key: identity, note: event.target.value });
            }}
            rows={2}
            maxLength={300}
            disabled={!hydrated}
            placeholder={status === "rejected" ? "说明本次修订了什么；不能原样重交" : "说明重新提交的修订内容"}
            className="mt-1 w-full resize-y border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1.5 text-base outline-none focus:border-[var(--color-gold)] disabled:opacity-60 sm:text-sm"
          />
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-[var(--color-ink-soft)]">
            {!hydrated && <span>正在读取本条修订说明…</span>}
            {hydrated && note && (
              <button
                type="button"
                onClick={() => {
                  try {
                    sessionStorage.removeItem(storageKey);
                  } catch {
                    // 存储不可用时仍允许明确放弃内存内容。
                  }
                  setNoteState({ key: identity, note: "" });
                  setStorageWarning(null);
                }}
                className="underline"
              >
                明确放弃本条修订说明
              </button>
            )}
          </div>
        </label>
      )}

      {storageWarning && (
        <p role="status" className="mt-2 border-l-2 border-[var(--color-gold)] pl-2 text-xs text-[var(--color-ink-soft)]">
          {storageWarning}
        </p>
      )}
      {error && <p role="alert" className="mt-2 border-l-2 border-[var(--color-cinnabar)] pl-2 text-[var(--color-cinnabar)]">{error}</p>}
      {staleSuccessNotice && (
        <p role="status" className="mt-2 border-l-2 border-[var(--color-gold)] pl-2 text-xs text-[var(--color-ink-soft)]">
          {staleSuccessNotice}
        </p>
      )}

      {!link ? (
        <p className="mt-2 text-xs text-[var(--color-ink-soft)]">拟旨流转接口未接入；本组件只作独立 UI 预览，不产生任何草稿或执行。</p>
      ) : actions.length === 0 ? (
        <p className="mt-2 text-xs text-[var(--color-ink-soft)]">当前没有可用的下一步（由服务端 actions 决定）。</p>
      ) : (
        <div className="mt-3 flex flex-wrap gap-2">
          {actions.map((action) => {
            const visible = !isVoided && !isExecuted && !conflict && !(status === "rejected" && action.kind === "submit");
            if (!visible) return null;
            return (
              <button
                key={`${action.kind}:${action.expectedRevision}`}
                type="button"
                disabled={!canAct || !action.enabled}
                title={action.disabledReason ?? undefined}
                onClick={() => void run(action)}
                className="border border-[var(--color-gold)]/60 px-3 py-1.5 text-sm disabled:opacity-40"
              >
                {actionLabel(action, status)}
              </button>
            );
          })}
        </div>
      )}

      {actions.some((action) => !action.enabled && action.disabledReason) && (
        <p className="mt-1 text-xs text-[var(--color-ink-soft)]">
          {actions.find((action) => !action.enabled && action.disabledReason)?.disabledReason}
        </p>
      )}
    </section>
  );
}
