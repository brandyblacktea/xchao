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

/**
 * 对话窗「口谕草稿」栏（C⑩）。
 *
 * 只起草、不执行：本期没有任何「御览通过 / 批准」入口；待御览卡片写
 * 「待御览（承办功能上线后可批准）」。修改会送审（草稿/待御览→待御览），
 * 撤回（草稿/待御览→已撤回）；驳回仅待御览。
 */
export function OralDecreePanel({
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
  const [editingId, setEditingId] = useState<string | null>(null);
  /** 开始编辑时的 revision：保存必须绑定它；之后列表刷新到新 revision 不能拿旧内容 + 新版本号提交。 */
  const [editingRevision, setEditingRevision] = useState<number | null>(null);
  const [title, setTitle] = useState("");
  const [oracleText, setOracleText] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  // 列表被重新加载（本窗口刷新/另一窗口更新）后，若版本已变化就显式提示冲突；输入保留不动。
  useEffect(() => {
    if (editingId === null || editingRevision === null) return;
    const current = drafts.find((draft) => draft.id === editingId);
    if (!current || current.revision !== editingRevision) setConflict(true);
  }, [drafts, editingId, editingRevision]);

  function startEdit(draft: WorkflowDraft): void {
    setEditingId(draft.id);
    setEditingRevision(draft.revision);
    setTitle(draft.title);
    setOracleText(draft.oracleText);
    setLocalError(null);
    setConflict(false);
  }

  function cancelEdit(): void {
    setEditingId(null);
    setEditingRevision(null);
    setLocalError(null);
    setConflict(false);
  }

  async function saveEdit(): Promise<void> {
    if (editingId === null || editingRevision === null) return;
    const titleError = titleValidationError(title);
    const textError = oracleValidationError(oracleText);
    if (titleError || textError) {
      setLocalError(titleError ?? textError);
      return;
    }
    const current = drafts.find((draft) => draft.id === editingId);
    // 版本变了：不提交、不静默覆盖；保留用户输入，提示冲突。
    if (!current || current.revision !== editingRevision || !draftActions(current.status).canEdit) {
      setConflict(true);
      setLocalError("草稿已更新，请刷新；你的修改仍保留");
      return;
    }
    const ok = await onUpdate(current, title.trim(), oracleText.trim());
    if (ok) {
      setEditingId(null);
      setEditingRevision(null);
      setLocalError(null);
      setConflict(false);
    }
  }

  function rebaseToLatest(current: WorkflowDraft): void {
    if (!draftActions(current.status).canEdit) return;
    setEditingRevision(current.revision);
    setConflict(false);
    setLocalError(null);
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="口谕草稿"
      data-testid="oral-decree-panel"
      className="absolute inset-0 z-40 flex flex-col bg-[var(--color-paper)]"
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
          只起草、不执行；草稿不写起居注、不改世界数值。修改即送审（进入待御览）。
        </p>

        {loadError && (
          <div role="alert" data-testid="oral-load-error"
            className="mt-3 border-l-2 border-[var(--color-cinnabar)] pl-3 text-sm text-[var(--color-cinnabar)]">
            <p>{loadError.message}</p>
            <button
              type="button"
              data-testid="oral-reload"
              disabled={loading}
              onClick={onReload}
              className="mt-1 border border-[var(--color-cinnabar)]/50 px-2 py-0.5 text-xs disabled:opacity-40"
            >
              {loading ? "重新加载中…" : "重新加载"}
            </button>
          </div>
        )}

        {failure && (
          <div role="alert" className="mt-3 border-l-2 border-[var(--color-cinnabar)] pl-3 text-sm text-[var(--color-cinnabar)]">
            <p>{failure.message}</p>
            {failure.kind === "not_configured" && failure.settingsPath && (
              <Link href={failure.settingsPath} className="mt-1 inline-block underline">
                设置 → 模型
              </Link>
            )}
            {failure.kind === "retryable" && <p className="mt-1 text-xs">可重试：按钮已恢复。</p>}
          </div>
        )}

        {loading && drafts.length === 0 ? (
          <p className="mt-4 text-sm text-[var(--color-ink-soft)]">正在读取口谕草稿…</p>
        ) : null}
        {!loading && !loadError && drafts.length === 0 ? (
          <p className="mt-4 text-sm text-[var(--color-ink-soft)]">尚无口谕草稿。可对自己已发送的消息点「传口谕」。</p>
        ) : null}
        {drafts.length > 0 ? (
          <ul className="mt-3 space-y-3">
            {drafts.map((draft) => {
              const actions = draftActions(draft.status);
              const editing = editingId === draft.id;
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

                  {editing ? (
                    <div className="mt-3 space-y-2">
                      <label className="block text-xs">
                        标题（最多 {WORKFLOW_TITLE_MAX} 字）
                        <input
                          value={title}
                          maxLength={WORKFLOW_TITLE_MAX}
                          onChange={(e) => setTitle(e.target.value)}
                          data-testid="oral-edit-title"
                          className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1"
                        />
                        <span className="text-[10px] text-[var(--color-ink-soft)]">{title.length}/{WORKFLOW_TITLE_MAX}</span>
                      </label>
                      <label className="block text-xs">
                        口谕原文（最多 {WORKFLOW_ORACLE_TEXT_MAX} 字）
                        <textarea
                          value={oracleText}
                          maxLength={WORKFLOW_ORACLE_TEXT_MAX}
                          rows={4}
                          onChange={(e) => setOracleText(e.target.value)}
                          data-testid="oral-edit-text"
                          className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1"
                        />
                        <span className="text-[10px] text-[var(--color-ink-soft)]">{oracleText.length}/{WORKFLOW_ORACLE_TEXT_MAX}</span>
                      </label>
                      {localError && <p role="alert" className="text-xs text-[var(--color-cinnabar)]">{localError}</p>}

                      {conflict && (
                        <div data-testid="oral-edit-conflict"
                          className="border-l-2 border-[var(--color-cinnabar)] pl-2 text-xs text-[var(--color-cinnabar)]">
                          <p>草稿已更新，请刷新；你的修改仍保留。</p>
                          <div className="mt-1 flex flex-wrap gap-2">
                            <button type="button" data-testid="oral-edit-reload" disabled={loading} onClick={onReload}
                              className="border border-[var(--color-gold)]/50 px-2 py-0.5 disabled:opacity-40">
                              刷新列表
                            </button>
                            <button type="button" data-testid="oral-edit-rebase"
                              disabled={draft.revision === editingRevision || !draftActions(draft.status).canEdit}
                              onClick={() => rebaseToLatest(draft)}
                              className="border border-[var(--color-cinnabar)]/50 px-2 py-0.5 disabled:opacity-40">
                              以最新版本继续编辑（会覆盖对方修改）
                            </button>
                          </div>
                        </div>
                      )}

                      <div className="flex flex-wrap gap-2">
                        <button type="button" data-testid="oral-edit-save" disabled={busy !== null}
                          onClick={() => void saveEdit()}
                          className="border border-[var(--color-gold)]/60 px-3 py-1 text-sm disabled:opacity-40">
                          {busy === `update:${draft.id}` ? "送审中…" : "保存并送审"}
                        </button>
                        <button type="button" data-testid="oral-edit-cancel" disabled={busy !== null} onClick={cancelEdit}
                          className="border border-[var(--color-ink-soft)]/40 px-3 py-1 text-sm disabled:opacity-40">
                          取消
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {actions.canEdit && (
                        <button type="button" disabled={busy !== null} onClick={() => startEdit(draft)}
                          className="border border-[var(--color-ink-soft)]/40 px-3 py-1 text-xs disabled:opacity-40">
                          修改
                        </button>
                      )}
                      {actions.canWithdraw && (
                        <button type="button" disabled={busy !== null}
                          onClick={() => void onWithdraw(draft)}
                          className="border border-[var(--color-ink-soft)]/40 px-3 py-1 text-xs disabled:opacity-40">
                          {busy === `withdraw:${draft.id}` ? "撤回中…" : "撤回"}
                        </button>
                      )}
                      {actions.canReject && (
                        <button type="button" disabled={busy !== null}
                          onClick={() => void onReject(draft)}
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
    </div>
  );
}
