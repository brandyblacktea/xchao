"use client";

import { useEffect, useRef, useState } from "react";

import {
  canShowFastConfirmation,
  conflictMessage,
  isAwaitingSealOrDispatch,
  isBlankDraft,
  isFastConfirmationCurrent,
  type EdictP2ActionResult,
  type EdictP2Callbacks,
  type EdictP2DraftVersion,
  type EdictP2View,
} from "@/lib/workflow/edict-p2";

/**
 * T07-P2 拟旨 / fast 单项确认的 C 线 **mock UI 组件**。
 *
 * 当前不接 A 线 API：只通过 `on*` 回调等待未来集成层注入；A 未合并前不会发请求。
 * - 拟旨人、权限、可办操作全部以 `view`（服务端 DTO 的 mock）为准，界面不自行授权；
 * - 未保存正文按 workflowId 保留，旧回包/切换会话不能覆盖当前输入；
 * - fast 只展示单一拨款，必须显式「仅办这一项」，确认绑定 revision + actionFp；
 * - drafter 批准后只显示等待用印/传达，不提供任何执行入口。
 */
function mockOk(): EdictP2ActionResult {
  return { ok: true };
}

interface LocalEdit {
  body: string;
  baseRevision: number;
  baseDraftVersion: number;
  baseServerBody: string;
  dirty: boolean;
  /** R11：实际保存回包的基线；用于与后续 DTO 完整比较，不自动跟新。 */
  savedRevision?: number;
  savedDraftVersion?: number;
}

export function EdictP2Panel({
  view,
  onGenerate,
  onSaveDraft,
  onSubmitForReview,
  onConfirmFast,
  onApprove,
  onRetry,
  scopeKey,
}: {
  view: EdictP2View;
  /** user/save 作用域（必填）；所有本地状态/确认按它 + workflow 隔离。 */
  scopeKey: string;
} & EdictP2Callbacks) {
  const [edits, setEdits] = useState<Record<string, LocalEdit>>({});
  const [localConfirmations, setLocalConfirmations] = useState<Record<string, { revision: number; actionFp: string }>>({});
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const [notices, setNotices] = useState<Record<string, string | undefined>>({});
  const [busyByKey, setBusyByKey] = useState<Record<string, { attempt: number; operation: string }>>({});
  const [pendingVersion, setPendingVersion] = useState<{
    scopeKey: string;
    workflowId: string;
    revision: number;
    draftVersion: number;
    serverBody: string;
    localBody: string;
    version: EdictP2DraftVersion;
  } | null>(null);
  /** R8：重载确认也冻结本地正文、目标/服务端正文与 revision/稿次。 */
  const [reloadConfirm, setReloadConfirm] = useState<{
    scopeKey: string;
    workflowId: string;
    revision: number;
    draftVersion: number;
    serverBody: string;
    localBody: string;
  } | null>(null);
  /** R4/R7：打开确认时冻结的绑定快照；直接比较原文，不用哈希。 */
  const [rebaseConfirm, setRebaseConfirm] = useState<{
    scopeKey: string;
    workflowId: string;
    revision: number;
    draftVersion: number;
    serverBody: string;
    localBody: string;
  } | null>(null);
  const currentWorkflowRef = useRef(view.workflowId);
  currentWorkflowRef.current = view.workflowId;
  const currentScopeRef = useRef(scopeKey);
  currentScopeRef.current = scopeKey;
  // 异步回包收尾必须读最新视图，不能读发起请求时的闭包快照。
  const latestViewRef = useRef(view);
  latestViewRef.current = view;
  const latestServerBodyRef = useRef(view.draft?.body ?? "");
  latestServerBodyRef.current = view.draft?.body ?? "";
  const latestServerDraftVersionRef = useRef(view.draft?.currentVersion ?? 0);
  latestServerDraftVersionRef.current = view.draft?.currentVersion ?? 0;
  /** 每次切工作流/新操作递增；旧回包即使同 workflow 迟到也不能收尾覆盖。 */
  const attemptSeqRef = useRef(0);

  useEffect(() => {
    attemptSeqRef.current += 1;
    // 历史稿/绑定确认必须绑定 user/save/workflow；切换或卸载后旧确认自动作废。
    setPendingVersion(null);
    setReloadConfirm(null);
    setRebaseConfirm(null);
  }, [view.workflowId, scopeKey]);

  const workflowId = view.workflowId;
  // R5：所有本地状态按 user/save + workflow 隔离；不依赖空 scope。
  const localStateKey = `${scopeKey}\u0000${workflowId}`;
  const serverBody = view.draft?.body ?? "";
  const serverDraftVersion = view.draft?.currentVersion ?? 0;
  const edit = edits[localStateKey];
  const body = edit?.body ?? serverBody;
  const dirty = edit?.dirty ?? false;
  const error = errors[localStateKey];
  const notice = notices[localStateKey];
  const busyCurrent = busyByKey[localStateKey] ?? null;
  const busy = busyCurrent?.operation ?? null;

  const missingAuthority = view.routeMode === "drafter" && (
    !view.drafter
    || !view.permissions.canDraft
    || view.permissions.missing.some((item) =>
      item.code === "DRAFTER_PERMISSION_REQUIRED"
      || item.code === "DRAFTER_PERMISSION_LOST"
      || item.code === "DRAFTER_CONFIG_MISSING")
  );
  // R13：旧基线相等不代表无冲突；只有正文与最新服务端正文一致、或显式重绑/重载后才安全。
  const serverMoved = Boolean(edit && (
    edit.baseRevision !== view.revision
    || edit.baseDraftVersion !== serverDraftVersion
    || edit.baseServerBody !== serverBody
  ));
  const bodyMatchesServer = body === serverBody;
  const savedConflict = Boolean(edit?.savedRevision !== undefined && (
    view.revision !== edit.savedRevision
    || serverDraftVersion !== edit.savedDraftVersion
    || serverBody !== edit.body
  ));
  const serverChanged = Boolean(edit && (savedConflict || (serverMoved && !bodyMatchesServer)));
  const awaitingSeal = isAwaitingSealOrDispatch(view);
  /** 任一确认框打开时禁止改变正文；保存请求在途同样禁止。 */
  const confirmationOpen = Boolean(pendingVersion || reloadConfirm || rebaseConfirm);
  const editingLocked = busyCurrent !== null || confirmationOpen;

  // 服务端版本更新：未编辑时跟进新稿；有未保存输入时只提示冲突，绝不覆盖。
  useEffect(() => {
    setEdits((prev) => {
      const current = prev[localStateKey];
      if (!current) return prev;
      // R11：保存后以回包为已保存基线；先处理 saved 状态，即使当前 dirty 也要在 DTO 追上时清冲突。
      if (current.savedRevision !== undefined) {
        const savedMatches = view.revision === current.savedRevision
          && serverDraftVersion === current.savedDraftVersion
          && serverBody === current.body;
        if (savedMatches) {
          return current.dirty ? { ...prev, [localStateKey]: { ...current, dirty: false } } : prev;
        }
        return current.dirty ? prev : { ...prev, [localStateKey]: { ...current, dirty: true } };
      }
      const baseMatchesServer = current.baseRevision === view.revision
        && current.baseDraftVersion === serverDraftVersion
        && current.baseServerBody === serverBody;
      if (baseMatchesServer) return prev;
      // 只有本地正文与最新服务端正文一致，才可无提示地重新锚定；否则保留玩家输入并显示冲突。
      if (current.body === serverBody) {
        return {
          ...prev,
          [localStateKey]: {
            ...current,
            baseRevision: view.revision,
            baseDraftVersion: serverDraftVersion,
            baseServerBody: serverBody,
            dirty: false,
            savedRevision: undefined,
            savedDraftVersion: undefined,
          },
        };
      }
      return prev;
    });
  }, [localStateKey, view.revision, serverDraftVersion, serverBody]);

  function setError(message: string | undefined): void {
    setErrors((prev) => ({ ...prev, [localStateKey]: message }));
  }

  function setNotice(message: string | undefined): void {
    setNotices((prev) => ({ ...prev, [localStateKey]: message }));
  }

  function changeBody(next: string): void {
    if (editingLocked) return;
    setEdits((prev) => {
      const current = prev[localStateKey];
      const matchesLatest = next === serverBody;
      const baseServerBody = matchesLatest ? serverBody : (current?.baseServerBody ?? serverBody);
      const baseRevision = matchesLatest ? view.revision : (current?.baseRevision ?? view.revision);
      const baseDraftVersion = matchesLatest ? serverDraftVersion : (current?.baseDraftVersion ?? serverDraftVersion);
      return {
        ...prev,
        [localStateKey]: {
          body: next,
          baseRevision,
          baseDraftVersion,
          baseServerBody,
          dirty: !matchesLatest && next !== baseServerBody,
          savedRevision: undefined,
          savedDraftVersion: undefined,
        },
      };
    });
    setNotice(undefined);
  }

  function isCurrentContext(workflowIdAtStart: string, scopeAtStart: string, attempt: number): boolean {
    return currentWorkflowRef.current === workflowIdAtStart
      && currentScopeRef.current === scopeAtStart
      && attemptSeqRef.current === attempt;
  }

  async function run(
    operation: string,
    action: () => EdictP2ActionResult | Promise<EdictP2ActionResult> | void,
  ): Promise<EdictP2ActionResult | null> {
    // R10：busy 按 scope+workflow 归属；其他 scope 的旧锁不能挡住当前上下文。
    if (busyByKey[localStateKey]) return null;
    const startedFor = view.workflowId;
    const startedScope = scopeKey;
    const startedKey = localStateKey;
    const attempt = ++attemptSeqRef.current;
    setBusyByKey((prev) => ({ ...prev, [startedKey]: { attempt, operation } }));
    setError(undefined);
    setNotice(undefined);
    try {
      const result = (await action()) ?? mockOk();
      if (!isCurrentContext(startedFor, startedScope, attempt)) return null;
      if (!result.ok) {
        const message = result.errorCode
          ? conflictMessage(result.errorCode, result.message)
          : result.message ?? "操作失败，请重试。";
        setError(message);
      }
      return result;
    } catch (error) {
      // R9：真实 Promise.reject 或同步 throw 也要显示错误、保留正文/dirty，不能逃逸成 unhandled rejection。
      if (!isCurrentContext(startedFor, startedScope, attempt)) return null;
      const message = error instanceof Error
        ? error.message || "操作异常，请重试。"
        : typeof error === "string" && error.trim()
          ? error
          : "操作异常，请重试。";
      setError(message);
      return { ok: false, message };
    } finally {
      // R10：只释放本次 attempt 自己的锁；旧 finally 不解锁新请求。
      setBusyByKey((prev) => {
        if (prev[startedKey]?.attempt !== attempt) return prev;
        const next = { ...prev };
        delete next[startedKey];
        return next;
      });
    }
  }

  async function saveDraft(): Promise<void> {
    if (editingLocked || missingAuthority || isBlankDraft(body) || serverChanged) return;
    // R13：正文与当前服务端完全一致时按当前 revision/稿次保存；否则必须使用编辑起始基线。
    const alignedToLatest = body === serverBody;
    const baseRevision = alignedToLatest ? view.revision : (edit?.baseRevision ?? view.revision);
    const baseDraftVersion = alignedToLatest ? serverDraftVersion : (edit?.baseDraftVersion ?? serverDraftVersion);
    const result = await run("save", () => onSaveDraft?.({
      workflowId,
      expectedRevision: baseRevision,
      body,
      baseDraftVersion,
    }) ?? mockOk());
    if (result?.ok) {
      const savedRevision = result.revision ?? baseRevision;
      const savedDraftVersion = result.draftVersion ?? baseDraftVersion;
      const latest = latestViewRef.current;
      // R11：保存回包为已保存基线；任何版本领先/落后或正文不同都保留已保存正文并转冲突。
      const serverAlreadyChanged = latest.revision !== savedRevision
        || (latest.draft?.currentVersion ?? 0) !== savedDraftVersion
        || latestServerBodyRef.current !== body;
      setEdits((prev) => ({
        ...prev,
        [localStateKey]: {
          body,
          baseRevision: savedRevision,
          baseDraftVersion: savedDraftVersion,
          baseServerBody: body,
          dirty: serverAlreadyChanged,
          savedRevision,
          savedDraftVersion,
        },
      }));
      setNotice(serverAlreadyChanged
        ? "稿件已保存；但服务端已有不同的版本/正文，请核对冲突后再决定是否跟新。"
        : "稿件已保存。");
    }
  }

  async function submitForReview(): Promise<void> {
    if (editingLocked || !view.permissions.canSubmit || dirty || serverChanged || isBlankDraft(body) || body !== serverBody) return;
    const result = await run("submit", () => onSubmitForReview?.({
      workflowId,
      expectedRevision: view.revision,
      draftVersion: serverDraftVersion,
    }) ?? mockOk());
    if (result?.ok) setNotice("已送御览。");
  }

  async function generateDraft(): Promise<void> {
    if (editingLocked || missingAuthority || !view.model.configured) return;
    const result = await run("generate", () => onGenerate?.() ?? mockOk());
    if (result?.ok) setNotice("已生成模型拟旨稿，请核对后保存/手改。");
  }

  function historyTargetValid(snapshot: { version: EdictP2DraftVersion }): boolean {
    const current = view.draft?.versions.find((item) => item.id === snapshot.version.id);
    return Boolean(current
      && current.version === snapshot.version.version
      && current.body === snapshot.version.body);
  }

  function loadVersion(version: EdictP2DraftVersion): void {
    if (editingLocked) return;
    // R14：未保存修改或尚未解决的服务端冲突都必须确认，不能因 dirty=false（改回旧基线）绕过。
    if (dirty || serverChanged) {
      setPendingVersion({
        scopeKey, workflowId, revision: view.revision, draftVersion: serverDraftVersion,
        serverBody, localBody: body, version,
      });
      return;
    }
    applyVersion(version);
  }

  function applyVersion(version: EdictP2DraftVersion): void {
    if (busyCurrent !== null) return;
    // R2：历史稿是「未保存内容」——基线仍是服务端当前稿，不能伪装成已保存。
    setEdits((prev) => ({
      ...prev,
      [localStateKey]: {
        body: version.body,
        baseRevision: view.revision,
        baseDraftVersion: serverDraftVersion,
        baseServerBody: serverBody,
        dirty: version.body !== serverBody,
      },
    }));
    setPendingVersion(null);
    setNotice(`已载入 v${version.version}（${version.authorKind === "model" ? "模型稿" : "手写稿"}）；尚未保存。`);
  }

  function openReloadConfirm(): void {
    if (editingLocked) return;
    setReloadConfirm({
      scopeKey, workflowId, revision: view.revision, draftVersion: serverDraftVersion,
      serverBody, localBody: body,
    });
  }

  function reloadServerDraft(): void {
    if (busyCurrent !== null) return;
    const snapshot = reloadConfirm;
    if (!snapshot
      || snapshot.scopeKey !== scopeKey
      || snapshot.workflowId !== workflowId
      || snapshot.revision !== view.revision
      || snapshot.draftVersion !== serverDraftVersion
      || snapshot.serverBody !== serverBody
      || snapshot.localBody !== body) {
      setReloadConfirm(null);
      setNotice("服务端或本地正文已变化，重载确认已取消。");
      return;
    }
    setEdits((prev) => ({
      ...prev,
      [localStateKey]: {
        body: serverBody,
        baseRevision: view.revision,
        baseDraftVersion: serverDraftVersion,
        baseServerBody: serverBody,
        dirty: false,
      },
    }));
    setReloadConfirm(null);
    setNotice("已载入服务端最新稿；本地未保存输入已放弃。");
  }

  async function copyText(text: string, label: string): Promise<void> {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(text);
      setNotice(`已复制${label}。`);
    } catch {
      setNotice("复制失败，请手动选择文本。");
    }
  }

  function openRebaseConfirm(): void {
    if (editingLocked || !edit || !serverChanged) return;
    setRebaseConfirm({
      scopeKey,
      workflowId,
      revision: view.revision,
      draftVersion: serverDraftVersion,
      serverBody,
      localBody: body,
    });
  }

  function rebaseOntoLatest(): void {
    // R4：确认时再次核对冻结快照；服务端/本地任一变化则拒绝绑定，保留输入。
    const snapshot = rebaseConfirm;
    if (busyCurrent !== null || !snapshot || !edit) return;
    if (snapshot.scopeKey !== scopeKey
      || snapshot.workflowId !== workflowId
      || snapshot.revision !== view.revision
      || snapshot.draftVersion !== serverDraftVersion
      || snapshot.serverBody !== serverBody
      || snapshot.localBody !== body) {
      setRebaseConfirm(null);
      setNotice("服务端或本地正文已变化，绑定确认已取消；请重新核对最新差异。");
      return;
    }
    setEdits((prev) => ({
      ...prev,
      [localStateKey]: {
        body,
        baseRevision: snapshot.revision,
        baseDraftVersion: snapshot.draftVersion,
        baseServerBody: snapshot.serverBody,
        dirty: true,
      },
    }));
    setRebaseConfirm(null);
    setNotice(`已把当前输入绑定到服务端 r${snapshot.revision}/v${snapshot.draftVersion}；保存前请再次核对。`);
  }

  // R8：历史稿覆盖确认打开后，目标/服务端/本地正文或版本变化 → 取消，保留输入。
  useEffect(() => {
    if (!pendingVersion) return;
    if (pendingVersion.scopeKey !== scopeKey
      || pendingVersion.workflowId !== workflowId
      || pendingVersion.revision !== view.revision
      || pendingVersion.draftVersion !== serverDraftVersion
      || pendingVersion.serverBody !== serverBody
      || pendingVersion.localBody !== body
      || !historyTargetValid(pendingVersion)) {
      setPendingVersion(null);
      setNotice("历史稿目标或服务端正文已变化，载入确认已取消；请重新核对。");
    }
  }, [pendingVersion, scopeKey, workflowId, view.revision, serverDraftVersion, serverBody, body, view.draft?.versions]);

  useEffect(() => {
    if (!reloadConfirm) return;
    if (reloadConfirm.scopeKey !== scopeKey
      || reloadConfirm.workflowId !== workflowId
      || reloadConfirm.revision !== view.revision
      || reloadConfirm.draftVersion !== serverDraftVersion
      || reloadConfirm.serverBody !== serverBody
      || reloadConfirm.localBody !== body) {
      setReloadConfirm(null);
      setNotice("服务端或本地正文已变化，重载确认已取消；请重新核对。");
    }
  }, [reloadConfirm, scopeKey, workflowId, view.revision, serverDraftVersion, serverBody, body]);

  // R4：确认框打开后服务端 revision/稿次/正文或本地正文变化 → 立即作废，保留输入。
  useEffect(() => {
    if (!rebaseConfirm) return;
    if (rebaseConfirm.scopeKey !== scopeKey
      || rebaseConfirm.workflowId !== workflowId
      || rebaseConfirm.revision !== view.revision
      || rebaseConfirm.draftVersion !== serverDraftVersion
      || rebaseConfirm.serverBody !== serverBody
      || rebaseConfirm.localBody !== body) {
      setRebaseConfirm(null);
      setNotice("服务端或本地正文已变化，绑定确认已取消；请重新核对最新差异。");
    }
  }, [rebaseConfirm, scopeKey, workflowId, view.revision, serverDraftVersion, serverBody, body]);

  const fastConfirmationCurrent = isFastConfirmationCurrent(view)
    || (() => {
      const local = localConfirmations[localStateKey];
      return Boolean(local && view.fastAction
        && local.revision === view.revision
        && local.actionFp === view.fastAction.actionFp);
    })();

  async function confirmFast(): Promise<void> {
    if (busyCurrent !== null || !canShowFastConfirmation(view)) return;
    const result = await run("fast-confirm", () => onConfirmFast?.({
      workflowId,
      expectedRevision: view.revision,
      actionFp: view.fastAction!.actionFp,
    }) ?? mockOk());
    if (result?.ok) {
      setLocalConfirmations((prev) => ({
        ...prev,
        [localStateKey]: { revision: view.revision, actionFp: view.fastAction!.actionFp },
      }));
      setNotice(`已确认仅办这一项（服务端版本 ${view.revision}）。`);
    }
  }

  async function approveFast(): Promise<void> {
    if (busyCurrent !== null || !fastConfirmationCurrent || !view.permissions.canApprove) return;
    const result = await run("approve", () => onApprove?.({
      workflowId,
      expectedRevision: view.revision,
    }) ?? mockOk());
    if (result?.ok) setNotice("已送交御览；不会在此执行。");
  }

  return (
    <section data-testid="edict-p2-panel"
      className="mt-3 border border-[var(--color-gold)]/40 bg-[var(--color-paper)] p-3 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-xs text-[var(--color-ink-soft)]">
            来源：{view.sourceLabel} · {view.routeMode === "fast" ? "快捷单项（fast）" : "拟旨（drafter）"}
          </p>
          <h3 className="mt-1 font-medium [overflow-wrap:anywhere]">{view.title}</h3>
        </div>
        <span className="border border-[var(--color-gold)]/40 px-2 py-0.5 text-xs">
          revision {view.revision}
        </span>
      </div>

      {view.routeMode === "drafter" && (view.drafter ? (
        <p data-testid="edict-p2-drafter" className="mt-2 text-xs text-[var(--color-ink-soft)]">
          当前拟旨人：{view.drafter.name}
          {view.drafter.post ? `（${view.drafter.post}）` : ""}
          {view.drafter.authorityVersion ? ` · 职权版本 ${view.drafter.authorityVersion}` : ""}
        </p>
      ) : (
        <p data-testid="edict-p2-no-drafter" className="mt-2 text-xs text-[var(--color-cinnabar)]">
          尚未指定拟旨人；不能自动替玩家指定或代签。
        </p>
      ))}

      {missingAuthority && (
        <div role="alert" data-testid="edict-p2-permission"
          className="mt-2 border-l-2 border-[var(--color-cinnabar)] pl-2 text-xs text-[var(--color-cinnabar)]">
          <p>拟旨节点未通过服务端权限校验：</p>
          <ul className="mt-1 list-disc pl-4">
            {view.permissions.missing.length > 0 ? view.permissions.missing.map((item) => (
              <li key={`${item.code}:${item.message}`}>{conflictMessage(item.code, item.message)}</li>
            )) : <li>缺少明确拟旨权；手写稿件也不能绕过。</li>}
          </ul>
          {onRetry && (
            <button type="button" data-testid="edict-p2-retry" onClick={onRetry}
              className="mt-1 border border-[var(--color-cinnabar)]/50 px-2 py-0.5">
              重新校验
            </button>
          )}
        </div>
      )}

      {!view.model.configured && !missingAuthority && (
        <div role="status" data-testid="edict-p2-model-missing"
          className="mt-2 border-l-2 border-[var(--color-gold)] pl-2 text-xs text-[var(--color-ink-soft)]">
          {conflictMessage("DRAFTER_MODEL_UNAVAILABLE", view.model.reason ?? undefined)}
          手写稿仍按拟旨权与同一流程校验。
        </div>
      )}

      {view.conflict && (
        <div role="alert" data-testid="edict-p2-conflict"
          className="mt-2 border-l-2 border-[var(--color-cinnabar)] pl-2 text-xs text-[var(--color-cinnabar)]">
          <p>{view.conflict.message || conflictMessage(view.conflict.code)}</p>
          {view.conflict.latestRevision !== undefined && <p>最新服务端版本：{view.conflict.latestRevision}</p>}
          {onRetry && (
            <button type="button" data-testid="edict-p2-conflict-retry" onClick={onRetry}
              className="mt-1 border border-[var(--color-cinnabar)]/50 px-2 py-0.5">
              刷新并核对（不覆盖我的输入）
            </button>
          )}
        </div>
      )}

      {serverChanged && (
        <div data-testid="edict-p2-server-changed"
          className="mt-2 border-l-2 border-[var(--color-gold)] pl-2 text-xs text-[var(--color-gold)]">
          <p>服务端稿件/版本已变化（现为 r{view.revision}/v{serverDraftVersion}）；你的未保存输入仍保留，保存已暂停。</p>
          <div className="mt-1 flex flex-wrap gap-2">
            <button type="button" data-testid="edict-p2-reload-server"
              disabled={editingLocked}
              onClick={openReloadConfirm}
              className="border border-[var(--color-cinnabar)]/50 px-2 py-0.5">
              重新加载服务端稿
            </button>
            <button type="button" data-testid="edict-p2-rebase-local"
              disabled={editingLocked}
              onClick={openRebaseConfirm}
              className="border border-[var(--color-gold)]/50 px-2 py-0.5">
              保留输入并绑定最新版本
            </button>
          </div>
        </div>
      )}

      {reloadConfirm && (
        <div data-testid="edict-p2-reload-confirm"
          className="mt-2 border-l-2 border-[var(--color-cinnabar)] pl-2 text-xs text-[var(--color-cinnabar)]">
          <p>重新加载会放弃你未保存的输入，载入服务端 r{reloadConfirm.revision}/v{reloadConfirm.draftVersion}。确定？</p>
          <div className="mt-1 flex flex-wrap gap-2">
            <button type="button" data-testid="edict-p2-reload-cancel" onClick={() => setReloadConfirm(null)}>
              保留我的输入
            </button>
            <button type="button" data-testid="edict-p2-reload-apply" disabled={busyCurrent !== null} onClick={reloadServerDraft}
              className="border border-[var(--color-cinnabar)]/50 px-2 py-0.5">
              放弃并载入服务端稿
            </button>
          </div>
        </div>
      )}

      {rebaseConfirm && (
        <div data-testid="edict-p2-rebase-confirm"
          className="mt-2 border-l-2 border-[var(--color-gold)] pl-2 text-xs text-[var(--color-gold)]">
          <p>
            将保留你的输入，并绑定到服务端 r{rebaseConfirm.revision}/v{rebaseConfirm.draftVersion}；保存时会以该版本提交。请直接核对下方双方原文。
          </p>
          <div className="mt-2 grid gap-2 md:grid-cols-2">
            <div>
              <p className="text-[var(--color-ink-soft)]">服务端最新正文</p>
              <pre data-testid="edict-p2-compare-server"
                className="max-h-32 overflow-auto whitespace-pre-wrap border border-[var(--color-ink-soft)]/30 p-1 text-[var(--color-ink)]">
                {rebaseConfirm.serverBody}
              </pre>
              <button type="button" data-testid="edict-p2-copy-server"
                onClick={() => void copyText(rebaseConfirm.serverBody, "服务端正文")}
                className="border border-[var(--color-ink-soft)]/40 px-2 py-0.5 text-[var(--color-ink-soft)]">
                复制服务端正文
              </button>
            </div>
            <div>
              <p className="text-[var(--color-ink-soft)]">我的未保存输入</p>
              <pre data-testid="edict-p2-compare-local"
                className="max-h-32 overflow-auto whitespace-pre-wrap border border-[var(--color-ink-soft)]/30 p-1 text-[var(--color-ink)]">
                {rebaseConfirm.localBody}
              </pre>
              <button type="button" data-testid="edict-p2-copy-local"
                onClick={() => void copyText(rebaseConfirm.localBody, "我的输入")}
                className="border border-[var(--color-ink-soft)]/40 px-2 py-0.5 text-[var(--color-ink-soft)]">
                复制我的输入
              </button>
            </div>
          </div>
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" data-testid="edict-p2-rebase-cancel" onClick={() => setRebaseConfirm(null)}>
              取消
            </button>
            <button type="button" data-testid="edict-p2-rebase-apply" disabled={busyCurrent !== null} onClick={rebaseOntoLatest}
              className="border border-[var(--color-gold)]/50 px-2 py-0.5">
              已核对，绑定并继续
            </button>
          </div>
        </div>
      )}

      {view.routeMode === "fast" ? (
        <div data-testid="edict-p2-fast" className="mt-3 space-y-2 border-t border-[var(--color-gold)]/20 pt-2">
          <p className="text-xs text-[var(--color-ink-soft)]">
            fast 首期只允许**单一简单拨款**；不在此处展示或确认其他动作。
          </p>
          {view.fastAction ? (
            <>
              <div data-testid="edict-p2-fast-action" className="space-y-1 border border-[var(--color-gold)]/30 p-2 text-xs">
                <p>将办：拨款 · 对象 {view.fastAction.target}</p>
                <p>
                  玩家输入：{view.fastAction.amount} {view.fastAction.unit}；引擎金额：
                  {view.fastAction.engineAmount} {view.fastAction.engineUnit}
                </p>
                <p>主办人：{view.fastAction.actor ?? "未指定（由引擎默认）"}</p>
                <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">argv：{view.fastAction.argv.join(" ")}</p>
                {canShowFastConfirmation(view) ? (
                  fastConfirmationCurrent ? (
                    <p data-testid="edict-p2-fast-confirmed" className="text-[var(--color-gold)]">
                      已确认：仅办这一项（服务端版本 {view.revision}，动作指纹已绑定）。
                    </p>
                  ) : (
                    <button type="button" data-testid="edict-p2-fast-confirm"
                      disabled={busyCurrent !== null}
                      onClick={() => void confirmFast()}
                      className="border border-[var(--color-gold)]/60 bg-[var(--color-gold)]/10 px-3 py-1 disabled:opacity-40">
                      {busy === "fast-confirm" ? "确认中…" : "仅办这一项"}
                    </button>
                  )
                ) : (
                  <p data-testid="edict-p2-fast-blocked" className="text-[var(--color-cinnabar)]">
                    {conflictMessage("FAST_CONFIRM_REQUIRED")}
                  </p>
                )}
                {fastConfirmationCurrent && view.permissions.canApprove && (
                  <button type="button" data-testid="edict-p2-fast-approve"
                    disabled={busyCurrent !== null}
                    onClick={() => void approveFast()}
                    className="border border-[var(--color-gold)]/60 px-3 py-1 disabled:opacity-40">
                    送交御览（仅此一项）
                  </button>
                )}
              </div>
            </>
          ) : (
            <p data-testid="edict-p2-fast-missing" className="text-xs text-[var(--color-cinnabar)]">
              没有可展示的单一拨款动作；不能确认或送审。
            </p>
          )}
        </div>
      ) : (
        <div data-testid="edict-p2-drafter-form" className="mt-3 space-y-2 border-t border-[var(--color-gold)]/20 pt-2">
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" data-testid="edict-p2-generate"
              disabled={missingAuthority || !view.model.configured || editingLocked}
              onClick={() => void generateDraft()}
              className="border border-[var(--color-gold)]/50 px-2 py-1 text-xs disabled:opacity-40">
              {busy === "generate" ? "生成中…" : "生成拟旨稿"}
            </button>
            {view.draft && (
              <span className="text-xs text-[var(--color-ink-soft)]">
                当前稿 v{view.draft.currentVersion} · {view.draft.authorKind === "model" ? "模型稿" : "手写稿"}
              </span>
            )}
            {view.generation?.status === "running" && (
              <span data-testid="edict-p2-generating" className="text-xs text-[var(--color-ink-soft)]">模型拟稿中…</span>
            )}
            {view.generation?.status === "failed" && (
              <span role="alert" className="text-xs text-[var(--color-cinnabar)]">
                {view.generation.message ?? "生成失败；可重试或手写。"}
              </span>
            )}
          </div>

          {view.draft && view.draft.versions.length > 0 && (
            <ul data-testid="edict-p2-versions" className="space-y-1 text-xs">
              {view.draft.versions.map((version) => (
                <li key={version.id} data-testid={`edict-p2-version-${version.version}`}
                  className="flex flex-wrap items-center gap-2">
                  <span>v{version.version} · {version.authorKind === "model" ? "模型稿" : "手写稿"}</span>
                  {version.authorName && <span className="text-[var(--color-ink-soft)]">{version.authorName}</span>}
                  <button type="button" data-testid={`edict-p2-load-version-${version.version}`}
                    disabled={editingLocked}
                    onClick={() => loadVersion(version)}
                    className="border border-[var(--color-ink-soft)]/40 px-2 py-0.5">
                    载入此稿
                  </button>
                </li>
              ))}
            </ul>
          )}

          {pendingVersion && pendingVersion.workflowId === workflowId && pendingVersion.scopeKey === scopeKey && (
            <div data-testid="edict-p2-load-confirm"
              className="border-l-2 border-[var(--color-cinnabar)] pl-2 text-xs text-[var(--color-cinnabar)]">
              <p>载入 v{pendingVersion.version.version} 会覆盖当前输入（含未保存修改或未解决的版本冲突）。确定？</p>
              <div className="mt-1 flex gap-2">
                <button type="button" data-testid="edict-p2-load-cancel" onClick={() => setPendingVersion(null)}
                  className="border border-[var(--color-ink-soft)]/40 px-2 py-0.5">保留我的输入</button>
                <button type="button" data-testid="edict-p2-load-apply" disabled={busyCurrent !== null} onClick={() => {
                  const snapshot = pendingVersion;
                  if (snapshot
                    && snapshot.workflowId === workflowId
                    && snapshot.scopeKey === scopeKey
                    && snapshot.revision === view.revision
                    && snapshot.draftVersion === serverDraftVersion
                    && snapshot.serverBody === serverBody
                    && snapshot.localBody === body
                    && historyTargetValid(snapshot)) {
                    applyVersion(snapshot.version);
                  } else {
                    setPendingVersion(null);
                    setNotice("历史稿目标或服务端正文已变化，载入确认已取消；请重新核对。");
                  }
                }}
                  className="border border-[var(--color-cinnabar)]/50 px-2 py-0.5">载入此稿</button>
              </div>
            </div>
          )}

          <label className="block text-xs">
            拟旨正文
            <textarea data-testid="edict-p2-body" value={body} rows={6}
              disabled={missingAuthority || editingLocked}
              onChange={(event) => changeBody(event.target.value)}
              className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1 disabled:opacity-50" />
          </label>
          {isBlankDraft(body) && (
            <p data-testid="edict-p2-empty" className="text-xs text-[var(--color-ink-soft)]">
              稿件为空：可手写，或配置模型后生成；空稿不能保存/送审。
            </p>
          )}

          <div className="flex flex-wrap gap-2">
            <button type="button" data-testid="edict-p2-save"
              disabled={missingAuthority || isBlankDraft(body) || serverChanged || editingLocked}
              onClick={() => void saveDraft()}
              className="border border-[var(--color-gold)]/50 px-2 py-1 text-xs disabled:opacity-40">
              {busy === "save" ? "保存中…" : dirty ? "保存修改（绑定当前版本）" : "保存草稿"}
            </button>
            <button type="button" data-testid="edict-p2-submit"
              disabled={missingAuthority || dirty || isBlankDraft(body)
                || body !== serverBody || !view.permissions.canSubmit || editingLocked}
              onClick={() => void submitForReview()}
              className="border border-[var(--color-gold)]/50 px-2 py-1 text-xs disabled:opacity-40">
              {busy === "submit" ? "送审中…" : "送御览"}
            </button>
          </div>
          {dirty && <p className="text-xs text-[var(--color-ink-soft)]">有未保存输入；送御览前需先保存。</p>}
        </div>
      )}

      {awaitingSeal && (
        <div data-testid="edict-p2-waiting"
          className="mt-3 border-l-2 border-[var(--color-gold)] pl-2 text-sm text-[var(--color-gold)]">
          <p>已批准，等待后续用印/传达（尚未执行）。</p>
          <p className="mt-1 text-xs text-[var(--color-ink-soft)]">
            本页面不提供执行入口；用印/传达实现前不会推进世界或扣费。
          </p>
        </div>
      )}

      {error && (
        <p role="alert" data-testid="edict-p2-error" className="mt-2 text-xs text-[var(--color-cinnabar)]">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" data-testid="edict-p2-notice" className="mt-2 text-xs text-[var(--color-ink-soft)]">
          {notice}
        </p>
      )}
    </section>
  );
}
