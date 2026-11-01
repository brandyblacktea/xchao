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
  info?: WorkflowFailureInfo;
  draft?: WorkflowDraft;
}

export interface UseOralDecrees {
  drafts: WorkflowDraft[];
  loading: boolean;
  busy: string | null;
  failure: WorkflowFailureInfo | null;
  reload: () => Promise<void>;
  findForMessage: (sourceMessageId: string) => WorkflowDraft | undefined;
  create: (characterId: string, sourceMessageId: string) => Promise<OralActionResult>;
  update: (draft: WorkflowDraft, title: string, oracleText: string) => Promise<OralActionResult>;
  withdraw: (draft: WorkflowDraft) => Promise<OralActionResult>;
  reject: (draft: WorkflowDraft) => Promise<OralActionResult>;
  clearFailure: () => void;
}

/**
 * 单聊「传口谕 / 口谕草稿」状态（C⑩）。
 *
 * - 打开会话时只读拉取草稿列表；
 * - 所有写操作带幂等键：网络重试复用同一个键，成功后清掉；新动作换新键；
 * - 连点防抖：同一时刻只允许一个在途请求；按钮由 `busy` 禁用；
 * - 409 自动重新载入草稿；503/400 映射成界面提示（见 `describeWorkflowFailure`）。
 */
export function useOralDecrees(saveId: string, conversationId: string | null): UseOralDecrees {
  const [drafts, setDrafts] = useState<WorkflowDraft[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<WorkflowFailureInfo | null>(null);
  const inFlight = useRef(false);
  const keys = useRef<Map<string, string>>(new Map());

  const reload = useCallback(async (): Promise<void> => {
    if (!conversationId) {
      setDrafts([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    const result = await fetchWorkflowDrafts(saveId, conversationId);
    if (result.ok) {
      setDrafts(result.data);
      setFailure(null);
    } else {
      setFailure(describeWorkflowFailure(result.status, result, Boolean(result.network)));
    }
    setLoading(false);
  }, [saveId, conversationId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const keyFor = useCallback((keyId: string): string => {
    const existing = keys.current.get(keyId);
    if (existing) return existing;
    const key = newWorkflowIdempotencyKey();
    keys.current.set(keyId, key);
    return key;
  }, []);

  const run = useCallback(async (
    busyId: string,
    keyId: string,
    operation: () => Promise<
      { ok: true; data: WorkflowDraft } | { ok: false; status: number; code?: number; error: string; data?: unknown; network?: boolean }
    >,
  ): Promise<OralActionResult> => {
    // 连点防抖：在途期间直接忽略第二次点击（按钮也会被 busy 禁用）。
    if (inFlight.current) return { ok: false };
    inFlight.current = true;
    setBusy(busyId);
    setFailure(null);
    try {
      const result = await operation();
      if (!result.ok) {
        const info = describeWorkflowFailure(result.status, result, Boolean(result.network));
        // 先重新载入再写提示：reload 成功会清空 failure，不能让冲突提示被清掉。
        if (info.reload) await reload();
        setFailure(info);
        return { ok: false, info };
      }
      keys.current.delete(keyId);
      await reload();
      return { ok: true, draft: result.data };
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  }, [reload]);

  const create = useCallback(async (characterId: string, sourceMessageId: string): Promise<OralActionResult> => {
    if (!conversationId) return { ok: false };
    return run(`create:${sourceMessageId}`, `create:${sourceMessageId}`, () =>
      createOralDecree(saveId, { conversationId, characterId, sourceMessageId }, keyFor(`create:${sourceMessageId}`)),
    );
  }, [conversationId, saveId, run, keyFor]);

  const update = useCallback(async (draft: WorkflowDraft, title: string, oracleText: string): Promise<OralActionResult> => {
    const keyId = `update:${draft.id}:${draft.revision}`;
    return run(`update:${draft.id}`, keyId, () =>
      updateWorkflowDraft(saveId, draft.id, { expectedRevision: draft.revision, title, oracleText }, keyFor(keyId)),
    );
  }, [saveId, run, keyFor]);

  const withdraw = useCallback(async (draft: WorkflowDraft): Promise<OralActionResult> => {
    const keyId = `withdraw:${draft.id}:${draft.revision}`;
    return run(`withdraw:${draft.id}`, keyId, () =>
      withdrawWorkflowDraft(saveId, draft.id, draft.revision, keyFor(keyId)),
    );
  }, [saveId, run, keyFor]);

  const reject = useCallback(async (draft: WorkflowDraft): Promise<OralActionResult> => {
    const keyId = `reject:${draft.id}:${draft.revision}`;
    return run(`reject:${draft.id}`, keyId, () =>
      rejectWorkflowDraft(saveId, draft.id, draft.revision, keyFor(keyId)),
    );
  }, [saveId, run, keyFor]);

  const findForMessage = useCallback(
    (sourceMessageId: string): WorkflowDraft | undefined =>
      drafts.find((draft) => draft.sourceMessageId === sourceMessageId && draft.status !== "withdrawn"),
    [drafts],
  );

  return {
    drafts, loading, busy, failure, reload, findForMessage, create, update, withdraw, reject,
    clearFailure: () => setFailure(null),
  };
}
