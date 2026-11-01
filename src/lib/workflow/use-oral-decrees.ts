"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  createOralDecree,
  fetchWorkflowDrafts,
  newWorkflowIdempotencyKey,
  rejectWorkflowDraft,
  updateWorkflowDraft,
  withdrawWorkflowDraft,
  type WorkflowDraft,
} from "./client";
import { describeWorkflowFailure, type WorkflowFailureInfo } from "./ui";

export interface OralActionResult {
  ok: boolean;
  /** 请求所属的会话已切换/卸载，结果被丢弃（不写当前会话）。 */
  stale?: boolean;
  info?: WorkflowFailureInfo;
  draft?: WorkflowDraft;
}

export interface UseOralDecrees {
  drafts: WorkflowDraft[];
  loading: boolean;
  busy: string | null;
  /** 写操作错误（创建/修改/撤回/驳回）。 */
  failure: WorkflowFailureInfo | null;
  /** 只读列表加载错误；与「成功空列表」区分，打开面板不清除。 */
  loadError: WorkflowFailureInfo | null;
  reload: () => Promise<void>;
  findForMessage: (sourceMessageId: string) => WorkflowDraft | undefined;
  create: (characterId: string, sourceMessageId: string) => Promise<OralActionResult>;
  /** 主入口：整段召见成谕。 */
  createSummon: (characterId: string) => Promise<OralActionResult>;
  /** 次要入口：仅就本条消息成谕（高级）。 */
  createSingle: (characterId: string, sourceMessageId: string) => Promise<OralActionResult>;
  update: (draft: WorkflowDraft, title: string, oracleText: string) => Promise<OralActionResult>;
  withdraw: (draft: WorkflowDraft) => Promise<OralActionResult>;
  reject: (draft: WorkflowDraft) => Promise<OralActionResult>;
  clearFailure: () => void;
}

interface Scope {
  saveId: string;
  conversationId: string | null;
  generation: number;
}

type RunResult =
  | { ok: true; data: WorkflowDraft }
  | { ok: false; status: number; code?: number; error: string; data?: unknown; network?: boolean };

/**
 * 单聊「传口谕 / 口谕草稿」状态（C⑩）。
 *
 * R1/R2 返修要点：
 * - **请求序号 + 作用域代次**：每次会话切换/卸载让旧代次失效；列表 GET 另有请求序号，
 *   旧的 reload 或写操作的收尾不能覆盖新状态、也不能写进切换后的会话；
 * - **读取失败 ≠ 成功空列表**：`loadError` 单独保留，打开面板不清除，可显式重新加载；
 *   写操作错误 `failure` 与读取错误互不覆盖；
 * - 写操作均带幂等键：网络重试复用同键，成功后清掉、新动作换新键；在途期间忽略连点。
 */
export function useOralDecrees(saveId: string, conversationId: string | null): UseOralDecrees {
  const [drafts, setDrafts] = useState<WorkflowDraft[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<WorkflowFailureInfo | null>(null);
  const [loadError, setLoadError] = useState<WorkflowFailureInfo | null>(null);

  const scopeGen = useRef(0);
  const scopeRef = useRef<Scope>({ saveId, conversationId, generation: 0 });
  const requestSeq = useRef(0);
  const inFlight = useRef(false);
  const keys = useRef<Map<string, string>>(new Map());

  /** 只读加载；只有「作用域代次 + 请求序号」都仍是最新时才允许写状态。 */
  const loadFor = useCallback(async (scope: Scope): Promise<void> => {
    const request = ++requestSeq.current;
    const isCurrent = (): boolean =>
      scopeRef.current.generation === scope.generation && request === requestSeq.current;

    if (!scope.conversationId) {
      if (isCurrent()) {
        setDrafts([]);
        setLoading(false);
        setLoadError(null);
      }
      return;
    }

    if (scopeRef.current.generation !== scope.generation) return;
    setLoading(true);
    const result = await fetchWorkflowDrafts(scope.saveId, scope.conversationId);
    if (!isCurrent()) return; // 旧 GET / 旧会话：丢弃，不覆盖新结果

    if (result.ok) {
      setDrafts(result.data);
      setLoadError(null);
    } else {
      // 读取失败保留错误；不要伪装成空列表。
      setLoadError(describeWorkflowFailure(result.status, result, Boolean(result.network)));
    }
    setLoading(false);
  }, []);

  const reload = useCallback(async (): Promise<void> => {
    await loadFor(scopeRef.current);
  }, [loadFor]);

  useEffect(() => {
    const generation = ++scopeGen.current;
    const scope: Scope = { saveId, conversationId, generation };
    scopeRef.current = scope;
    requestSeq.current += 1;
    inFlight.current = false;
    setDrafts([]);
    setLoading(false);
    setBusy(null);
    setFailure(null);
    setLoadError(null);
    void loadFor(scope);

    return () => {
      // 切会话/卸载：旧代次立即失效，迟到响应不得写状态。
      requestSeq.current += 1;
      inFlight.current = false;
      if (scopeRef.current.generation === generation) {
        scopeRef.current = { ...scope, generation: generation + 1 };
      }
    };
  }, [saveId, conversationId, loadFor]);

  const keyFor = useCallback((scope: Scope, keyId: string): string => {
    const scoped = `${scope.generation}:${keyId}`;
    const existing = keys.current.get(scoped);
    if (existing) return existing;
    const key = newWorkflowIdempotencyKey();
    keys.current.set(scoped, key);
    return key;
  }, []);

  const run = useCallback(async (
    busyId: string,
    keyId: string,
    operation: (scope: Scope) => Promise<RunResult>,
  ): Promise<OralActionResult> => {
    const scope = scopeRef.current;
    if (!scope.conversationId) return { ok: false };
    // 连点防抖：在途期间忽略第二次点击（按钮也会被 busy 禁用）。
    if (inFlight.current) return { ok: false };
    inFlight.current = true;
    setBusy(busyId);
    setFailure(null);

    try {
      const result = await operation(scope);
      // 会话已切换/卸载：写操作收尾一律丢弃，不写当前会话。
      if (scopeRef.current.generation !== scope.generation) return { ok: false, stale: true };

      if (!result.ok) {
        const info = describeWorkflowFailure(result.status, result, Boolean(result.network));
        // 冲突先重新载入；再写错误提示，避免被成功 reload 清掉。
        if (info.reload) await loadFor(scope);
        if (scopeRef.current.generation === scope.generation) setFailure(info);
        return { ok: false, info };
      }

      keys.current.delete(`${scope.generation}:${keyId}`);
      await loadFor(scope);
      if (scopeRef.current.generation !== scope.generation) return { ok: false, stale: true };
      return { ok: true, draft: result.data };
    } finally {
      if (scopeRef.current.generation === scope.generation) {
        inFlight.current = false;
        setBusy(null);
      }
    }
  }, [loadFor]);

  const createSummon = useCallback(async (characterId: string): Promise<OralActionResult> => {
    const scope = scopeRef.current;
    if (!scope.conversationId) return { ok: false };
    const keyId = "create:summon";
    return run("create:summon", keyId, (current) =>
      createOralDecree(
        current.saveId,
        { conversationId: current.conversationId!, characterId, mode: "summon" },
        keyFor(current, keyId),
      ),
    );
  }, [run, keyFor]);

  const createSingle = useCallback(async (characterId: string, sourceMessageId: string): Promise<OralActionResult> => {
    const scope = scopeRef.current;
    if (!scope.conversationId) return { ok: false };
    const keyId = `create:${sourceMessageId}`;
    return run(`create:${sourceMessageId}`, keyId, (current) =>
      createOralDecree(
        current.saveId,
        { conversationId: current.conversationId!, characterId, sourceMessageId, mode: "single_message" },
        keyFor(current, keyId),
      ),
    );
  }, [run, keyFor]);

  // 兼容旧调用：默认走「就本条成谕」。
  const create = createSingle;

  const update = useCallback(async (draft: WorkflowDraft, title: string, oracleText: string): Promise<OralActionResult> => {
    const keyId = `update:${draft.id}:${draft.revision}`;
    return run(`update:${draft.id}`, keyId, (scope) =>
      updateWorkflowDraft(
        scope.saveId,
        draft.id,
        { expectedRevision: draft.revision, title, oracleText },
        keyFor(scope, keyId),
      ),
    );
  }, [run, keyFor]);

  const withdraw = useCallback(async (draft: WorkflowDraft): Promise<OralActionResult> => {
    const keyId = `withdraw:${draft.id}:${draft.revision}`;
    return run(`withdraw:${draft.id}`, keyId, (scope) =>
      withdrawWorkflowDraft(scope.saveId, draft.id, draft.revision, keyFor(scope, keyId)),
    );
  }, [run, keyFor]);

  const reject = useCallback(async (draft: WorkflowDraft): Promise<OralActionResult> => {
    const keyId = `reject:${draft.id}:${draft.revision}`;
    return run(`reject:${draft.id}`, keyId, (scope) =>
      rejectWorkflowDraft(scope.saveId, draft.id, draft.revision, keyFor(scope, keyId)),
    );
  }, [run, keyFor]);

  const findForMessage = useCallback(
    (sourceMessageId: string): WorkflowDraft | undefined =>
      drafts.find((draft) => draft.sourceMessageId === sourceMessageId && draft.status !== "withdrawn"),
    [drafts],
  );

  return {
    drafts, loading, busy, failure, loadError, reload, findForMessage, create,
    createSummon, createSingle, update, withdraw, reject,
    clearFailure: () => setFailure(null),
  };
}
