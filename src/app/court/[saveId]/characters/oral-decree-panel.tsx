"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import type { WorkflowDraft } from "@/lib/workflow/client";
import {
  draftActions,
  oracleValidationError,
  titleValidationError,
  WORKFLOW_ORACLE_TEXT_MAX,
  WORKFLOW_TITLE_MAX,
  workflowStatusLabel,
  type WorkflowFailureInfo,
} from "@/lib/workflow/ui";

/** 每条草稿的未保存编辑缓冲：切换草稿/关闭面板都不丢，只有显式放弃才删除。 */
interface EditBuffer {
  /** 开始编辑时的 revision；保存必须绑定它。 */
  revision: number;
  title: string;
  oracleText: string;
  originalTitle: string;
  originalText: string;
  conflict: boolean;
}

function isDirty(buffer: EditBuffer): boolean {
  return buffer.title !== buffer.originalTitle || buffer.oracleText !== buffer.originalText;
}

/**
 * 对话窗「口谕草稿」栏（C⑩）。
 *
 * 只起草、不执行：没有「御览通过 / 批准」入口；修改会送审，撤回/驳回按状态机。
 *
 * 未保存输入纪律（PR65 返修）：
 * - 每条草稿各有一份编辑缓冲：点另一条「修改」不会替换当前输入，切回来还在；
 * - 关闭面板再打开也不丢（面板保持挂载，只隐藏）；
 * - 列表刷新到新 revision / 草稿消失 → 显式冲突提示，输入保留；
 * - 只有点「取消」并再确认「放弃修改」才真正丢弃输入；
 * - 保存始终用「开始编辑时」的 revision，冲突时绝不静默覆盖。
 */
export function OralDecreePanel({
  open = true,
  conversationId = "",
  drafts,
  loading,
  busy,
  failure,
  loadError,
  onReload,
  onClose,
  onUpdate,
  onWithdraw,
  onReject,
}: {
  /** 面板是否可见；隐藏时保持挂载以保留未保存输入。 */
  open?: boolean;
  /** 会话标识变化时清空未保存缓冲，避免跨会话串内容。 */
  conversationId?: string;
  drafts: WorkflowDraft[];
  loading: boolean;
  busy: string | null;
  failure: WorkflowFailureInfo | null;
  loadError: WorkflowFailureInfo | null;
  onReload: () => void;
  onClose: () => void;
  onUpdate: (draft: WorkflowDraft, title: string, oracleText: string) => Promise<boolean>;
  onWithdraw: (draft: WorkflowDraft) => Promise<boolean>;
  onReject: (draft: WorkflowDraft) => Promise<boolean>;
}) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const [buffers, setBuffers] = useState<Record<string, EditBuffer>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);

  useEffect(() => {
    if (open) closeRef.current?.focus();
  }, [open]);

  // 换会话：旧会话的未保存缓冲不能带进新会话。
  useEffect(() => {
    setBuffers({});
    setEditingId(null);
    setLocalError(null);
    setDiscardOpen(false);
  }, [conversationId]);

  // 列表刷新后，为每条缓冲重新判断冲突（revision 变了 / 草稿消失 / 状态不可编辑）。
  useEffect(() => {
    setBuffers((prev) => {
      let changed = false;
      const next: Record<string, EditBuffer> = { ...prev };
      for (const [id, buffer] of Object.entries(prev)) {
        const current = drafts.find((draft) => draft.id === id);
        const conflict = !current || current.revision !== buffer.revision || !draftActions(current.status).canEdit;
        if (buffer.conflict !== conflict) {
          next[id] = { ...buffer, conflict };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [drafts]);

  const editingDraft = editingId ? drafts.find((draft) => draft.id === editingId) ?? null : null;
  const editingBuffer = editingId ? buffers[editingId] ?? null : null;
  const editingMissing = editingId !== null && editingDraft === null;

  function startEdit(draft: WorkflowDraft): void {
    setEditingId(draft.id);
    setLocalError(null);
    setBuffers((prev) => {
      const existing = prev[draft.id];
      if (existing) {
        return {
          ...prev,
          [draft.id]: {
            ...existing,
            conflict: existing.conflict || draft.revision !== existing.revision || !draftActions(draft.status).canEdit,
          },
        };
      }
      return {
        ...prev,
        [draft.id]: {
          revision: draft.revision,
          title: draft.title,
          oracleText: draft.oracleText,
          originalTitle: draft.title,
          originalText: draft.oracleText,
          conflict: false,
        },
      };
    });
  }

  function updateBuffer(patch: Partial<Pick<EditBuffer, "title" | "oracleText">>): void {
    if (!editingId) return;
    setBuffers((prev) => {
      const buffer = prev[editingId];
      if (!buffer) return prev;
      return { ...prev, [editingId]: { ...buffer, ...patch } };
    });
  }

  function removeBuffer(id: string): void {
    setBuffers((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setEditingId((current) => (current === id ? null : current));
    setLocalError(null);
  }

  function requestCancel(): void {
    if (!editingId || !editingBuffer) return;
    if (isDirty(editingBuffer)) {
      setDiscardOpen(true); // 有未保存内容：必须显式确认丢弃
      return;
    }
    removeBuffer(editingId);
  }

  function confirmDiscard(): void {
    if (!editingId) return;
    removeBuffer(editingId);
    setDiscardOpen(false);
  }

  async function saveEdit(): Promise<void> {
    if (!editingId || !editingBuffer) return;
    const titleError = titleValidationError(editingBuffer.title);
    const textError = oracleValidationError(editingBuffer.oracleText);
    if (titleError || textError) {
      setLocalError(titleError ?? textError);
      return;
    }
    const current = editingDraft;
    // 版本变了 / 草稿消失 / 状态不可编辑：不提交、不静默覆盖；输入保留。
    if (!current || current.revision !== editingBuffer.revision || !draftActions(current.status).canEdit) {
      setBuffers((prev) => {
        const buffer = prev[editingId]!;
        return { ...prev, [editingId]: { ...buffer, conflict: true } };
      });
      setLocalError("草稿已更新，请刷新；你的修改仍保留");
      return;
    }
    const ok = await onUpdate(current, editingBuffer.title.trim(), editingBuffer.oracleText.trim());
    if (ok) removeBuffer(editingId);
  }

  function rebaseToLatest(current: WorkflowDraft): void {
    if (!editingId || !draftActions(current.status).canEdit) return;
    setBuffers((prev) => {
      const buffer = prev[editingId];
      if (!buffer) return prev;
      return { ...prev, [editingId]: { ...buffer, revision: current.revision, conflict: false } };
    });
    setLocalError(null);
  }

  function renderEditor(draft: WorkflowDraft | null, buffer: EditBuffer) {
    return (
      <div className="mt-3 space-y-2">
        <label className="block text-xs">
          标题（最多 {WORKFLOW_TITLE_MAX} 字）
          <input
            value={buffer.title}
            maxLength={WORKFLOW_TITLE_MAX}
            onChange={(event) => updateBuffer({ title: event.target.value })}
            data-testid="oral-edit-title"
            className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1"
          />
          <span className="text-[10px] text-[var(--color-ink-soft)]">{buffer.title.length}/{WORKFLOW_TITLE_MAX}</span>
        </label>
        <label className="block text-xs">
          口谕原文（最多 {WORKFLOW_ORACLE_TEXT_MAX} 字）
          <textarea
            value={buffer.oracleText}
            maxLength={WORKFLOW_ORACLE_TEXT_MAX}
            rows={4}
            onChange={(event) => updateBuffer({ oracleText: event.target.value })}
            data-testid="oral-edit-text"
            className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1"
          />
          <span className="text-[10px] text-[var(--color-ink-soft)]">{buffer.oracleText.length}/{WORKFLOW_ORACLE_TEXT_MAX}</span>
        </label>
        {localError && <p role="alert" className="text-xs text-[var(--color-cinnabar)]">{localError}</p>}

        {buffer.conflict && (
          <div data-testid="oral-edit-conflict"
            className="border-l-2 border-[var(--color-cinnabar)] pl-2 text-xs text-[var(--color-cinnabar)]">
            <p>{draft ? "草稿已更新，请刷新；你的修改仍保留。" : "草稿已不在列表中，未保存内容仍保留。"}</p>
            <div className="mt-1 flex flex-wrap gap-2">
              <button type="button" data-testid="oral-edit-reload" disabled={loading} onClick={onReload}
                className="border border-[var(--color-gold)]/50 px-2 py-0.5 disabled:opacity-40">
                刷新列表
              </button>
              {draft && (
                <button type="button" data-testid="oral-edit-rebase"
                  disabled={draft.revision === buffer.revision || !draftActions(draft.status).canEdit}
                  onClick={() => rebaseToLatest(draft)}
                  className="border border-[var(--color-cinnabar)]/50 px-2 py-0.5 disabled:opacity-40">
                  以最新版本继续编辑（会覆盖对方修改）
                </button>
              )}
            </div>
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          <button type="button" data-testid="oral-edit-save" disabled={busy !== null || !draft}
            onClick={() => void saveEdit()}
            className="border border-[var(--color-gold)]/60 px-3 py-1 text-sm disabled:opacity-40">
            {busy === `update:${editingId}` ? "送审中…" : "保存并送审"}
          </button>
          <button type="button" data-testid="oral-edit-cancel" disabled={busy !== null} onClick={requestCancel}
            className="border border-[var(--color-ink-soft)]/40 px-3 py-1 text-sm disabled:opacity-40">
            取消
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="口谕草稿"
      aria-hidden={!open}
      data-testid="oral-decree-panel"
      className={`${open ? "absolute inset-0 z-40 flex flex-col bg-[var(--color-paper)]" : "hidden"}`}
    >
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--color-gold)]/30 px-4 py-3">
        <h2 className="text-base font-medium tracking-widest">口谕草稿</h2>
        <div className="flex items-center gap-2">
          <button type="button" data-testid="oral-refresh" disabled={loading} onClick={onReload}
            className="border border-[var(--color-gold)]/40 px-2 py-1 text-xs text-[var(--color-ink-soft)] disabled:opacity-40">
            {loading ? "刷新中…" : "刷新"}
          </button>
          <button ref={closeRef} type="button" onClick={onClose}
            className="border border-[var(--color-gold)]/50 px-3 py-1.5 text-sm hover:bg-[var(--color-gold)]/10">
            关闭
          </button>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        <p className="text-xs leading-6 text-[var(--color-ink-soft)]">
          只起草、不执行；修改即送审。未保存的修改按草稿分别保留，切换/关闭再打开都不会丢。
        </p>

        {loadError && (
          <div role="alert" data-testid="oral-load-error"
            className="mt-3 border-l-2 border-[var(--color-cinnabar)] pl-3 text-sm text-[var(--color-cinnabar)]">
            <p>{loadError.message}</p>
            <button type="button" data-testid="oral-reload" disabled={loading} onClick={onReload}
              className="mt-1 border border-[var(--color-cinnabar)]/50 px-2 py-0.5 text-xs disabled:opacity-40">
              {loading ? "重新加载中…" : "重新加载"}
            </button>
          </div>
        )}

        {failure && (
          <div role="alert" className="mt-3 border-l-2 border-[var(--color-cinnabar)] pl-3 text-sm text-[var(--color-cinnabar)]">
            <p>{failure.message}</p>
            {failure.kind === "not_configured" && failure.settingsPath && (
              <Link href={failure.settingsPath} className="mt-1 inline-block underline">设置 → 模型</Link>
            )}
            {failure.kind === "retryable" && <p className="mt-1 text-xs">可重试：按钮已恢复。</p>}
          </div>
        )}

        {loading && drafts.length === 0 ? (
          <p className="mt-4 text-sm text-[var(--color-ink-soft)]">正在读取口谕草稿…</p>
        ) : null}
        {!loading && !loadError && drafts.length === 0 && editingId === null ? (
          <p className="mt-4 text-sm text-[var(--color-ink-soft)]">尚无口谕草稿。可对自己已发送的消息点「传口谕」。</p>
        ) : null}

        {editingMissing && editingBuffer && (
          <div data-testid="oral-edit-orphan" className="mt-3 border border-[var(--color-cinnabar)]/40 p-3 text-sm">
            <p className="font-medium text-[var(--color-cinnabar)]">有一条未保存编辑的草稿已不在列表中</p>
            <p className="mt-1 text-xs text-[var(--color-ink-soft)]">输入仍保留；刷新列表或显式放弃。</p>
            {renderEditor(null, editingBuffer)}
          </div>
        )}

        {drafts.length > 0 ? (
          <ul className="mt-3 space-y-3">
            {drafts.map((draft) => {
              const actions = draftActions(draft.status);
              const editing = editingId === draft.id;
              const buffer = buffers[draft.id];
              return (
                <li key={draft.id} data-testid={`oral-draft-${draft.id}`}
                  className="border border-[var(--color-gold)]/30 p-3 text-sm">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <p className="font-medium">{draft.title}</p>
                    <span className="text-xs text-[var(--color-gold)]">{workflowStatusLabel(draft.status)}</span>
                  </div>
                  <p className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] text-[var(--color-ink-soft)]">
                    {draft.oracleText}
                  </p>
                  {draft.status === "awaiting_review" && (
                    <p className="mt-1 text-xs text-[var(--color-ink-soft)]">待御览（承办功能上线后可批准）</p>
                  )}

                  {editing && buffer ? renderEditor(draft, buffer) : (
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      {buffer && (
                        <span data-testid={`oral-draft-dirty-${draft.id}`} className="text-xs text-[var(--color-gold)]">
                          有未保存修改
                        </span>
                      )}
                      {actions.canEdit && (
                        <button type="button" disabled={busy !== null} onClick={() => startEdit(draft)}
                          className="border border-[var(--color-ink-soft)]/40 px-3 py-1 text-xs disabled:opacity-40">
                          修改
                        </button>
                      )}
                      {actions.canWithdraw && (
                        <button type="button" disabled={busy !== null} onClick={() => void onWithdraw(draft)}
                          className="border border-[var(--color-ink-soft)]/40 px-3 py-1 text-xs disabled:opacity-40">
                          {busy === `withdraw:${draft.id}` ? "撤回中…" : "撤回"}
                        </button>
                      )}
                      {actions.canReject && (
                        <button type="button" disabled={busy !== null} onClick={() => void onReject(draft)}
                          className="border border-[var(--color-cinnabar)]/50 px-3 py-1 text-xs text-[var(--color-cinnabar)] disabled:opacity-40">
                          {busy === `reject:${draft.id}` ? "驳回中…" : "驳回"}
                        </button>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>

      {discardOpen && editingBuffer && (
        <div className="absolute inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div role="dialog" aria-modal="true" aria-label="放弃未保存修改" data-testid="oral-discard-confirm"
            className="w-full max-w-md border border-[var(--color-gold)]/50 bg-[var(--color-paper)] p-4 shadow-2xl">
            <h3 className="text-base font-medium tracking-widest">放弃未保存修改？</h3>
            <p className="mt-2 text-sm text-[var(--color-ink-soft)]">
              当前草稿有未保存的标题/口谕原文。放弃后这些输入会丢失。
            </p>
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <button type="button" data-testid="oral-discard-continue" onClick={() => setDiscardOpen(false)}
                className="border border-[var(--color-gold)]/60 px-3 py-1.5 text-sm">
                继续编辑
              </button>
              <button type="button" data-testid="oral-discard-confirm-button" onClick={confirmDiscard}
                className="border border-[var(--color-cinnabar)]/60 bg-[var(--color-cinnabar)]/90 px-3 py-1.5 text-sm text-[var(--color-paper)]">
                放弃修改
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
