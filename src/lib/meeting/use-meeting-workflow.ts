"use client";

import { useCallback, useRef, useState } from "react";

import type { MeetingWorkflowLinkData } from "@/app/court/[saveId]/characters/meeting-types";

import {
  MEETING_WORKFLOW_API_AVAILABLE,
  MEETING_WORKFLOW_IDENTITY_MISMATCH_MESSAGE,
  MEETING_WORKFLOW_PENDING_UNKNOWN_HINT,
  buildMeetingWorkflowWriteIdentity,
  createMeetingWorkflowTransport,
  meetingWorkflowFailureInfo,
  meetingWorkflowWriteKeyId,
  meetingWorkflowWriteOutcomeUnknown,
  meetingWorkflowWriteRotatesIdempotencyKey,
  newMeetingWorkflowIdempotencyKey,
  normalizeMeetingWorkflowNote,
  parseWorkflowLinksFromMeetingDetail,
  type MeetingWorkflowResubmitInput,
  type MeetingWorkflowSubmitInput,
  type MeetingWorkflowWriteResult,
  type MeetingWorkflowWriteTransport,
} from "./meeting-workflow-api";
import type { WorkflowFailureInfo } from "@/lib/workflow/ui";

export interface MeetingWorkflowPendingWrite {
  identity: string;
  kind: "submit" | "resubmit";
}

export interface MeetingWorkflowActionOutcome {
  ok: boolean;
  /** scope/操作序号已变，回包被丢弃（可能已在服务端成功，需安全刷新）。 */
  stale?: boolean;
  /** 有结果未知的原请求且 payload 已变，须对账或显式放弃。 */
  needsReconciliation?: boolean;
  /** 本次失败时结果未知，已保留原幂等键供同 identity 重试。 */
  outcomeUnknown?: boolean;
  info?: WorkflowFailureInfo;
  link?: MeetingWorkflowLinkData;
}

export interface UseMeetingWorkflowOptions {
  saveId: string;
  meetingId: string;
  userId: string | undefined;
  /** A 合并后注入真实 transport；缺省为 disabled。 */
  transport?: MeetingWorkflowWriteTransport | null;
}

export interface UseMeetingWorkflow {
  /** 与 `MEETING_WORKFLOW_API_AVAILABLE` 一致；false 时不应把写回调当作已接通。 */
  apiAvailable: boolean;
  busy: boolean;
  failure: WorkflowFailureInfo | null;
  staleSuccess: boolean;
  /** 网络/5xx 等结果未知时保留的原请求身份；改正文须 reconcile 或 abandon。 */
  pendingWrite: MeetingWorkflowPendingWrite | null;
  clearFailure: () => void;
  clearStaleSuccess: () => void;
  /** 读取成功并确认状态后清除 pending；同 identity 重试仍复用原键。 */
  reconcilePendingWrite: () => void;
  /** 显式放弃原请求并轮换该 identity 的幂等键（用于改用新说明/新操作）。 */
  abandonPendingWrite: () => void;
  linksFromDetail: (meetingDetail: unknown) => Record<string, MeetingWorkflowLinkData> | undefined;
  submit: (input: {
    resolutionId: string;
    expectedRevision: number;
    sourceResolutionVersion: number;
  }) => Promise<MeetingWorkflowActionOutcome>;
  resubmit: (input: {
    resolutionId: string;
    predecessorWorkflowId: string;
    note: string;
    expectedRevision: number;
    sourceResolutionVersion: number;
  }) => Promise<MeetingWorkflowActionOutcome>;
}

interface Scope {
  userId: string;
  saveId: string;
  meetingId: string;
  generation: number;
}

/**
 * 会议 workflow 写操作 hook（B 线接缝）。
 *
 * R3 + 幂等边界：identity 绑定完整 payload/来源版本；结果未知时 pendingWrite，
 * 禁止不同正文复用原键；迟到成功返回 `{ stale: true }`。
 *
 * 操作所有权（R5）：每个 scope 同一时刻只有一个操作有权写回状态，序号由新操作、
 * `abandonPendingWrite`、`reconcilePendingWrite` 三者之一作废。**所有**异步结果路径
 * （同/跨 generation、成功/未知/明确失败、finally）都先过这层校验，所有权失效即丢弃：
 * 旧回包不得复活或清除 pending/failure、不得覆盖后续操作状态、不得提前释放新操作 busy。
 * 所有权只在 scope 内失效，切走再切回不失效，因此仍有效的在途写与同 identity 重试照常。
 */
export function useMeetingWorkflow(options: UseMeetingWorkflowOptions): UseMeetingWorkflow {
  const transport = createMeetingWorkflowTransport(options.transport);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<WorkflowFailureInfo | null>(null);
  const [staleSuccess, setStaleSuccess] = useState(false);
  const [pendingWrite, setPendingWrite] = useState<MeetingWorkflowPendingWrite | null>(null);

  const scopeGen = useRef(0);
  const scopeRef = useRef<Scope>({
    userId: options.userId ?? "",
    saveId: options.saveId,
    meetingId: options.meetingId,
    generation: 0,
  });
  const actionSeq = useRef(0);
  /**
   * 每个 scope 当前唯一仍有权写回的操作序号；新操作/放弃/对账会作废旧序号。
   * 与 scope 代次无关：切走再切回不失效，只有同 scope 的 abandon/reconcile/新操作才失效。
   */
  const ownedOperationSeq = useRef<Map<string, number>>(new Map());
  const ownershipToken = useRef(0);
  /** 幂等键按 scope + 原请求身份存放，切会议/切代次都不重建，保证同 identity 重试复用。 */
  const keysByRequest = useRef<Map<string, string>>(new Map());
  const pendingWriteRef = useRef<MeetingWorkflowPendingWrite | null>(null);
  const pendingByScope = useRef<Map<string, MeetingWorkflowPendingWrite | null>>(new Map());
  const unknownFailureByScope = useRef<Map<string, WorkflowFailureInfo>>(new Map());
  interface InFlightWrite {
    scopeKey: string;
    scope: Scope;
    identity: string;
    kind: MeetingWorkflowPendingWrite["kind"];
    seq: number;
    keyId: string;
    key: string;
  }
  /** R4：在途写按 scope 归属，避免一个 scope 的请求覆盖另一个 scope 的在途记录。 */
  const inFlightByScope = useRef<Map<string, InFlightWrite>>(new Map());

  const viewScope = scopeKeyOf(options);
  const prevScopeKey = useRef(viewScope);
  if (prevScopeKey.current !== viewScope) {
    const leavingScope = prevScopeKey.current;
    const leavingInflight = inFlightByScope.current.get(leavingScope) ?? null;
    const leavingPending =
      pendingWriteRef.current ??
      (leavingInflight?.scopeKey === leavingScope
        ? { identity: leavingInflight.identity, kind: leavingInflight.kind }
        : null);
    pendingByScope.current.set(leavingScope, leavingPending);

    prevScopeKey.current = viewScope;
    scopeGen.current += 1;
    scopeRef.current = {
      userId: options.userId ?? "",
      saveId: options.saveId,
      meetingId: options.meetingId,
      generation: scopeGen.current,
    };

    // 离开 scope 只换视图：该 scope 仍有效的操作所有权与幂等键都留在原 scope 存储里。
    const restoredPending = pendingByScope.current.get(viewScope) ?? null;
    pendingWriteRef.current = restoredPending;
    const resumedInflight = inFlightByScope.current.has(viewScope);
    setBusy(resumedInflight);
    setStaleSuccess(false);
    setPendingWrite(restoredPending);
    setFailure(
      restoredPending !== null ? (unknownFailureByScope.current.get(viewScope) ?? null) : null,
    );
  }

  const keyFor = useCallback((scopeKey: string, keyId: string): string => {
    const requestKey = requestKeyOf(scopeKey, keyId);
    const existing = keysByRequest.current.get(requestKey);
    if (existing) return existing;
    const key = newMeetingWorkflowIdempotencyKey();
    keysByRequest.current.set(requestKey, key);
    return key;
  }, []);

  const rotateKeyForIdentity = useCallback((scopeKey: string, identity: string): void => {
    keysByRequest.current.delete(requestKeyOf(scopeKey, meetingWorkflowWriteKeyId(identity)));
  }, []);

  const setPendingForScope = useCallback((
    scope: Scope,
    pending: MeetingWorkflowPendingWrite | null,
  ): void => {
    const scopeKey = scopeKeyOf(scope);
    pendingWriteRef.current = pending;
    pendingByScope.current.set(scopeKey, pending);
    if (pending === null) unknownFailureByScope.current.delete(scopeKey);
    setPendingWrite(pending);
  }, []);

  const unknownFailureInfo = useCallback((result: Extract<MeetingWorkflowWriteResult, { ok: false }>): WorkflowFailureInfo => {
    const info = meetingWorkflowFailureInfo(result);
    return {
      ...info,
      message: info.message
        ? `${info.message} ${MEETING_WORKFLOW_PENDING_UNKNOWN_HINT}`
        : MEETING_WORKFLOW_PENDING_UNKNOWN_HINT,
      reload: true,
    };
  }, []);

  const invalidateScopeOperation = useCallback((scopeKey: string): void => {
    ownershipToken.current += 1;
    ownedOperationSeq.current.set(scopeKey, -ownershipToken.current);
  }, []);

  /**
   * 异步结果的**唯一**状态写回入口（同/跨 generation、成功/未知/明确失败都走这里）。
   *
   * 只有仍持有该 scope 操作所有权（序号未被 abandon / reconcile / 新操作作废）的回包
   * 才允许改 pending / failure / 幂等键；否则返回 `{ applied: false }`，调用方只丢弃，
   * 不得复活、清除或覆盖后续操作的状态。
   */
  const applyWriteResultToScopeStorage = useCallback((
    scope: Scope,
    identity: string,
    kind: MeetingWorkflowPendingWrite["kind"],
    keyId: string,
    key: string,
    result: MeetingWorkflowWriteResult,
    seq: number,
  ): { applied: boolean; unknownInfo?: WorkflowFailureInfo } => {
    const scopeKey = scopeKeyOf(scope);
    if (ownedOperationSeq.current.get(scopeKey) !== seq) return { applied: false };
    const currentPending = pendingByScope.current.get(scopeKey) ?? null;
    if (
      currentPending !== null
      && (currentPending.identity !== identity || currentPending.kind !== kind)
    ) {
      return { applied: false };
    }
    const requestKey = requestKeyOf(scopeKey, keyId);

    const clearPending = () => {
      pendingByScope.current.set(scopeKey, null);
      unknownFailureByScope.current.delete(scopeKey);
    };

    if (!result.ok) {
      if (meetingWorkflowWriteOutcomeUnknown(result)) {
        const unknownInfo = unknownFailureInfo(result);
        keysByRequest.current.set(requestKey, key);
        pendingByScope.current.set(scopeKey, { identity, kind });
        unknownFailureByScope.current.set(scopeKey, unknownInfo);
        return { applied: true, unknownInfo };
      }
      // 明确失败（4xx，含 409/幂等冲突）：结果已定，必须释放 pending。
      if (meetingWorkflowWriteRotatesIdempotencyKey(result)) {
        keysByRequest.current.delete(requestKey);
      }
      clearPending();
      return { applied: true };
    }

    keysByRequest.current.delete(requestKey);
    clearPending();
    return { applied: true };
  }, [unknownFailureInfo]);

  const syncViewStateFromScopeStorage = useCallback((scopeKey: string): void => {
    const stored = pendingByScope.current.get(scopeKey) ?? null;
    pendingWriteRef.current = stored;
    setPendingWrite(stored);
    setFailure(stored !== null ? unknownFailureByScope.current.get(scopeKey) ?? null : null);
  }, []);

  /**
   * 显式结束本 scope 的当前操作：作废其所有权并移出在途表。
   * 之后该操作的任何迟到回包一律丢弃（不得复活/清除/覆盖后续状态、不得抢先解除新操作 busy）。
   */
  const releaseScopeOperation = useCallback((scopeKey: string): void => {
    invalidateScopeOperation(scopeKey);
    inFlightByScope.current.delete(scopeKey);
  }, [invalidateScopeOperation]);

  const reconcilePendingWrite = useCallback((): void => {
    const scope = scopeRef.current;
    const scopeKey = scopeKeyOf(scope);
    // 对账成功只解除「待对账」，同 identity 重试仍复用原键；旧回包所有权一并作废。
    releaseScopeOperation(scopeKey);
    setPendingForScope(scope, null);
    setFailure(null);
    setBusy(inFlightByScope.current.has(scopeKey));
  }, [releaseScopeOperation, setPendingForScope]);

  const abandonPendingWrite = useCallback((): void => {
    const pending = pendingWriteRef.current;
    const scope = scopeRef.current;
    const scopeKey = scopeKeyOf(scope);
    if (pending) rotateKeyForIdentity(scopeKey, pending.identity);
    releaseScopeOperation(scopeKey);
    setPendingForScope(scope, null);
    setFailure(null);
    setBusy(inFlightByScope.current.has(scopeKey));
  }, [releaseScopeOperation, rotateKeyForIdentity, setPendingForScope]);

  const runWrite = useCallback(async (
    identity: string,
    kind: MeetingWorkflowPendingWrite["kind"],
    operation: (scope: Scope, key: string) => Promise<MeetingWorkflowWriteResult>,
  ): Promise<MeetingWorkflowActionOutcome> => {
    const scope = scopeRef.current;
    if (!scope.userId) return { ok: false };

    const pending = pendingWriteRef.current;
    if (pending && pending.identity !== identity) {
      const info: WorkflowFailureInfo = {
        kind: "retryable",
        message: MEETING_WORKFLOW_IDENTITY_MISMATCH_MESSAGE,
        reload: true,
      };
      setFailure(info);
      return { ok: false, needsReconciliation: true, info };
    }

    const currentScopeKey = scopeKeyOf(scopeRef.current);
    if (inFlightByScope.current.has(currentScopeKey)) {
      return { ok: false };
    }

    const keyId = meetingWorkflowWriteKeyId(identity);
    const seq = ++actionSeq.current;
    const captured = { generation: scope.generation, seq };
    const capturedScope = { ...scope };
    const capturedScopeKey = scopeKeyOf(capturedScope);
    ownedOperationSeq.current.set(capturedScopeKey, seq);
    setBusy(true);
    setFailure(null);
    setStaleSuccess(false);

    try {
      const key = keyFor(capturedScopeKey, keyId);
      inFlightByScope.current.set(capturedScopeKey, {
        scopeKey: capturedScopeKey,
        scope: capturedScope,
        identity,
        kind,
        seq: captured.seq,
        keyId,
        key,
      });
      const result = await operation(scope, key);

      const viewingCapturedScope = scopeKeyOf(scopeRef.current) === capturedScopeKey;
      const generationChanged = scopeRef.current.generation !== captured.generation;
      // 所有结果路径（同/跨 generation、成功/未知/明确失败）统一过所有权校验。
      const { applied, unknownInfo } = applyWriteResultToScopeStorage(
        capturedScope,
        identity,
        kind,
        keyId,
        key,
        result,
        captured.seq,
      );

      // 所有权已失效（abandon / reconcile / 新操作）：只丢弃，不碰任何 pending/failure/key/busy。
      if (!applied) return { ok: false, stale: true };

      // 只刷新自己 scope 的视图；其它会议视图的 pending/failure 不受影响。
      if (viewingCapturedScope) syncViewStateFromScopeStorage(capturedScopeKey);

      if (!result.ok) {
        const info = unknownInfo
          ? viewingCapturedScope
            ? unknownFailureByScope.current.get(capturedScopeKey) ?? unknownInfo
            : unknownInfo
          : meetingWorkflowFailureInfo(result);
        if (!unknownInfo && !generationChanged && viewingCapturedScope) setFailure(info);
        return {
          ok: false,
          ...(generationChanged ? { stale: true as const } : {}),
          ...(unknownInfo ? { outcomeUnknown: true } : {}),
          info,
        };
      }

      if (generationChanged) {
        if (viewingCapturedScope) setStaleSuccess(true);
        return { ok: false, stale: true, link: result.link };
      }
      return { ok: true, link: result.link };
    } finally {
      const inflight = inFlightByScope.current.get(capturedScopeKey);
      const completingOperation =
        inflight !== undefined
        && inflight.seq === captured.seq
        && inflight.identity === identity;
      if (completingOperation) {
        inFlightByScope.current.delete(capturedScopeKey);
      }
      // busy 只反映当前视图 scope 是否仍有在途写；旧 scope 的 finally 不解锁新操作。
      setBusy(inFlightByScope.current.has(scopeKeyOf(scopeRef.current)));
    }
  }, [
    applyWriteResultToScopeStorage,
    keyFor,
    syncViewStateFromScopeStorage,
  ]);

  const submit = useCallback(async (input: {
    resolutionId: string;
    expectedRevision: number;
    sourceResolutionVersion: number;
  }): Promise<MeetingWorkflowActionOutcome> => {
    const scope = scopeRef.current;
    const identity = buildMeetingWorkflowWriteIdentity({
      userId: scope.userId,
      saveId: scope.saveId,
      meetingId: scope.meetingId,
      resolutionId: input.resolutionId,
      kind: "submit",
      expectedRevision: input.expectedRevision,
      sourceResolutionVersion: input.sourceResolutionVersion,
    });
    return runWrite(identity, "submit", (s, key) =>
      transport.submit(
        {
          saveId: s.saveId,
          meetingId: s.meetingId,
          resolutionId: input.resolutionId,
          expectedRevision: input.expectedRevision,
        } satisfies MeetingWorkflowSubmitInput,
        key,
      ),
    );
  }, [runWrite, transport]);

  const resubmit = useCallback(async (input: {
    resolutionId: string;
    predecessorWorkflowId: string;
    note: string;
    expectedRevision: number;
    sourceResolutionVersion: number;
  }): Promise<MeetingWorkflowActionOutcome> => {
    const scope = scopeRef.current;
    const note = normalizeMeetingWorkflowNote(input.note);
    const identity = buildMeetingWorkflowWriteIdentity({
      userId: scope.userId,
      saveId: scope.saveId,
      meetingId: scope.meetingId,
      resolutionId: input.resolutionId,
      kind: "resubmit",
      expectedRevision: input.expectedRevision,
      sourceResolutionVersion: input.sourceResolutionVersion,
      predecessorWorkflowId: input.predecessorWorkflowId,
      note,
    });
    return runWrite(identity, "resubmit", (s, key) =>
      transport.resubmit(
        {
          saveId: s.saveId,
          meetingId: s.meetingId,
          resolutionId: input.resolutionId,
          expectedRevision: input.expectedRevision,
          predecessorWorkflowId: input.predecessorWorkflowId,
          note,
        } satisfies MeetingWorkflowResubmitInput,
        key,
      ),
    );
  }, [runWrite, transport]);

  const linksFromDetail = useCallback((meetingDetail: unknown) => {
    if (!isRecord(meetingDetail)) return undefined;
    const meetingId = readString(meetingDetail.meetingId) ?? readNestedMeetingId(meetingDetail);
    const saveId = readString(meetingDetail.saveId) ?? readNestedSaveId(meetingDetail);
    const context =
      meetingId !== null
        ? { meetingId, saveId: saveId ?? undefined }
        : undefined;
    return parseWorkflowLinksFromMeetingDetail(meetingDetail.workflowLinks, context);
  }, []);

  return {
    apiAvailable: MEETING_WORKFLOW_API_AVAILABLE,
    busy,
    failure,
    staleSuccess,
    pendingWrite,
    clearFailure: () => setFailure(null),
    clearStaleSuccess: () => setStaleSuccess(false),
    reconcilePendingWrite,
    abandonPendingWrite,
    linksFromDetail,
    submit,
    resubmit,
  };
}

/** scope 键与 hook 的视图键一致：user/save/meeting 三元组，与 generation 无关。 */
function scopeKeyOf(scope: { userId?: string | undefined; saveId: string; meetingId: string }): string {
  return `${scope.userId ?? ""}\u0000${scope.saveId}\u0000${scope.meetingId}`;
}

function requestKeyOf(scopeKey: string, keyId: string): string {
  return `${scopeKey}\u0000${keyId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function readNestedMeetingId(detail: Record<string, unknown>): string | null {
  const meeting = detail.meeting;
  if (!isRecord(meeting)) return null;
  return readString(meeting.id);
}

function readNestedSaveId(detail: Record<string, unknown>): string | null {
  const meeting = detail.meeting;
  if (!isRecord(meeting)) return null;
  return readString(meeting.saveId);
}
