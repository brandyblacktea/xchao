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
  const inFlight = useRef(false);
  const keys = useRef<Map<string, string>>(new Map());
  const pendingWriteRef = useRef<MeetingWorkflowPendingWrite | null>(null);
  const pendingByScope = useRef<Map<string, MeetingWorkflowPendingWrite | null>>(new Map());
  const keysByScope = useRef<Map<string, Map<string, string>>>(new Map());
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
  const inFlightWriteRef = useRef<InFlightWrite | null>(null);

  const viewScope = `${options.userId ?? ""}\u0000${options.saveId}\u0000${options.meetingId}`;
  const prevScopeKey = useRef(viewScope);
  if (prevScopeKey.current !== viewScope) {
    const leavingScope = prevScopeKey.current;
    const leavingInflight = inFlightWriteRef.current;
    const leavingPending =
      pendingWriteRef.current ??
      (leavingInflight?.scopeKey === leavingScope
        ? { identity: leavingInflight.identity, kind: leavingInflight.kind }
        : null);
    pendingByScope.current.set(leavingScope, leavingPending);
    keysByScope.current.set(leavingScope, new Map(keys.current));

    prevScopeKey.current = viewScope;
    scopeGen.current += 1;
    scopeRef.current = {
      userId: options.userId ?? "",
      saveId: options.saveId,
      meetingId: options.meetingId,
      generation: scopeGen.current,
    };
    actionSeq.current += 1;
    inFlight.current = false;

    const restoredPending = pendingByScope.current.get(viewScope) ?? null;
    const restoredKeysRaw = keysByScope.current.get(viewScope);
    const migratedKeys = new Map<string, string>();
    if (restoredKeysRaw) {
      for (const [scoped, key] of restoredKeysRaw) {
        const sep = scoped.indexOf(":");
        const keyId = sep >= 0 ? scoped.slice(sep + 1) : scoped;
        migratedKeys.set(`${scopeGen.current}:${keyId}`, key);
      }
    }
    keys.current = migratedKeys;
    pendingWriteRef.current = restoredPending;
    const resumedInflight = inFlightWriteRef.current?.scopeKey === viewScope;
    inFlight.current = resumedInflight;
    setBusy(resumedInflight);
    setStaleSuccess(false);
    setPendingWrite(restoredPending);
    setFailure(
      restoredPending !== null ? (unknownFailureByScope.current.get(viewScope) ?? null) : null,
    );
  }

  const guard = useCallback((captured: { generation: number; seq: number }): boolean => {
    return scopeRef.current.generation === captured.generation && actionSeq.current === captured.seq;
  }, []);

  const keyFor = useCallback((scope: Scope, keyId: string): string => {
    const scoped = `${scope.generation}:${keyId}`;
    const existing = keys.current.get(scoped);
    if (existing) return existing;
    const key = newMeetingWorkflowIdempotencyKey();
    keys.current.set(scoped, key);
    return key;
  }, []);

  const rotateKeyForIdentity = useCallback((scope: Scope, identity: string): void => {
    keys.current.delete(`${scope.generation}:${meetingWorkflowWriteKeyId(identity)}`);
  }, []);

  const pendingScopeKey = useCallback((scope: Scope): string => {
    return `${scope.userId}\u0000${scope.saveId}\u0000${scope.meetingId}`;
  }, []);

  const setPendingForScope = useCallback((scope: Scope, pending: MeetingWorkflowPendingWrite | null): void => {
    const scopeKey = pendingScopeKey(scope);
    pendingWriteRef.current = pending;
    pendingByScope.current.set(scopeKey, pending);
    if (pending === null) {
      unknownFailureByScope.current.delete(scopeKey);
    }
    setPendingWrite(pending);
  }, [pendingScopeKey]);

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

  const applyWriteResultToScopeStorage = useCallback((
    scope: Scope,
    identity: string,
    kind: MeetingWorkflowPendingWrite["kind"],
    keyId: string,
    key: string,
    result: MeetingWorkflowWriteResult,
  ): void => {
    const scopeKey = pendingScopeKey(scope);
    const storeKeys = () => {
      let scopedKeys = keysByScope.current.get(scopeKey);
      if (!scopedKeys) {
        scopedKeys = new Map<string, string>();
        keysByScope.current.set(scopeKey, scopedKeys);
      }
      return scopedKeys;
    };

    if (!result.ok) {
      if (meetingWorkflowWriteRotatesIdempotencyKey(result)) {
        storeKeys().delete(`${scope.generation}:${keyId}`);
        pendingByScope.current.set(scopeKey, null);
        unknownFailureByScope.current.delete(scopeKey);
        return;
      }
      if (meetingWorkflowWriteOutcomeUnknown(result)) {
        storeKeys().set(`${scope.generation}:${keyId}`, key);
        pendingByScope.current.set(scopeKey, { identity, kind });
        unknownFailureByScope.current.set(scopeKey, unknownFailureInfo(result));
      }
      return;
    }

    storeKeys().delete(`${scope.generation}:${keyId}`);
    pendingByScope.current.set(scopeKey, null);
    unknownFailureByScope.current.delete(scopeKey);
  }, [pendingScopeKey, unknownFailureInfo]);

  const syncViewStateFromScopeStorage = useCallback((): void => {
    const scopeKey = pendingScopeKey(scopeRef.current);
    const stored = pendingByScope.current.get(scopeKey) ?? null;
    pendingWriteRef.current = stored;
    setPendingWrite(stored);
    if (stored !== null) {
      const storedFailure = unknownFailureByScope.current.get(scopeKey) ?? null;
      if (storedFailure) {
        setFailure(storedFailure);
      }
    }
  }, [pendingScopeKey]);

  const reconcilePendingWrite = useCallback((): void => {
    setPendingForScope(scopeRef.current, null);
  }, [setPendingForScope]);

  const abandonPendingWrite = useCallback((): void => {
    const pending = pendingWriteRef.current;
    if (pending) {
      rotateKeyForIdentity(scopeRef.current, pending.identity);
    }
    setPendingForScope(scopeRef.current, null);
    setFailure(null);
  }, [rotateKeyForIdentity, setPendingForScope]);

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

    if (inFlight.current) {
      return { ok: false };
    }

    const keyId = meetingWorkflowWriteKeyId(identity);
    const seq = ++actionSeq.current;
    const captured = { generation: scope.generation, seq };
    const capturedScope = { ...scope };
    const capturedScopeKey = pendingScopeKey(capturedScope);
    inFlight.current = true;
    setBusy(true);
    setFailure(null);
    setStaleSuccess(false);

    try {
      const key = keyFor(scope, keyId);
      inFlightWriteRef.current = {
        scopeKey: capturedScopeKey,
        scope: capturedScope,
        identity,
        kind,
        seq: captured.seq,
        keyId,
        key,
      };
      const result = await operation(scope, key);

      const generationStale = scopeRef.current.generation !== captured.generation;
      const seqStale = !guard(captured);

      if (generationStale) {
        applyWriteResultToScopeStorage(capturedScope, identity, kind, keyId, key, result);
        const sameViewScope = pendingScopeKey(scopeRef.current) === capturedScopeKey;
        if (sameViewScope) {
          syncViewStateFromScopeStorage();
          if (!result.ok && meetingWorkflowWriteOutcomeUnknown(result)) {
            const unknownInfo = unknownFailureInfo(result);
            setFailure(unknownInfo);
            return { ok: false, stale: true, info: unknownInfo, outcomeUnknown: true };
          }
        }
        return { ok: false, stale: true };
      }

      if (!result.ok) {
        const info = meetingWorkflowFailureInfo(result);
        if (meetingWorkflowWriteRotatesIdempotencyKey(result)) {
          rotateKeyForIdentity(scope, identity);
          setPendingForScope(scope, null);
        } else if (meetingWorkflowWriteOutcomeUnknown(result)) {
          setPendingForScope(scope, { identity, kind });
          const unknownInfo = unknownFailureInfo(result);
          if (seqStale) {
            applyWriteResultToScopeStorage(capturedScope, identity, kind, keyId, key, result);
            syncViewStateFromScopeStorage();
            return { ok: false, stale: true, outcomeUnknown: true };
          }
          setFailure(unknownInfo);
          return { ok: false, info: unknownInfo, outcomeUnknown: true };
        }
        if (seqStale) {
          return { ok: false, stale: true, info };
        }
        setFailure(info);
        return { ok: false, info };
      }

      if (seqStale) {
        applyWriteResultToScopeStorage(capturedScope, identity, kind, keyId, key, result);
        syncViewStateFromScopeStorage();
        setStaleSuccess(true);
        return { ok: false, stale: true, link: result.link };
      }

      rotateKeyForIdentity(scope, identity);
      setPendingForScope(scope, null);
      return { ok: true, link: result.link };
    } finally {
      const inflight = inFlightWriteRef.current;
      const completingOperation =
        inflight !== null &&
        inflight.seq === captured.seq &&
        inflight.scope.generation === captured.generation;
      if (completingOperation) {
        inFlightWriteRef.current = null;
      }

      const viewScopeKey = pendingScopeKey(scopeRef.current);
      const stillInFlightForView = inFlightWriteRef.current?.scopeKey === viewScopeKey;

      if (stillInFlightForView) {
        inFlight.current = true;
        setBusy(true);
      } else if (guard(captured)) {
        inFlight.current = false;
        setBusy(false);
      } else if (scopeRef.current.generation === captured.generation) {
        inFlight.current = false;
        setBusy(false);
      } else {
        inFlight.current = false;
        if (viewScopeKey === capturedScopeKey && completingOperation) {
          setBusy(false);
        }
      }
    }
  }, [
    applyWriteResultToScopeStorage,
    guard,
    keyFor,
    pendingScopeKey,
    rotateKeyForIdentity,
    setPendingForScope,
    syncViewStateFromScopeStorage,
    unknownFailureInfo,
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
