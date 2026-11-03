"use client";

import { useCallback, useRef, useState } from "react";

import type { MeetingWorkflowLinkData } from "@/app/court/[saveId]/characters/meeting-types";

import {
  MEETING_WORKFLOW_API_AVAILABLE,
  createMeetingWorkflowTransport,
  meetingWorkflowFailureInfo,
  meetingWorkflowWriteRotatesIdempotencyKey,
  newMeetingWorkflowIdempotencyKey,
  parseWorkflowLinksFromMeetingDetail,
  scopedMeetingWorkflowKeyId,
  type MeetingWorkflowResubmitInput,
  type MeetingWorkflowSubmitInput,
  type MeetingWorkflowWriteResult,
  type MeetingWorkflowWriteTransport,
} from "./meeting-workflow-api";
import type { WorkflowFailureInfo } from "@/lib/workflow/ui";

export interface MeetingWorkflowActionOutcome {
  ok: boolean;
  /** scope/操作序号已变，回包被丢弃（可能已在服务端成功，需安全刷新）。 */
  stale?: boolean;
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
  clearFailure: () => void;
  clearStaleSuccess: () => void;
  linksFromDetail: (meetingDetail: unknown) => Record<string, MeetingWorkflowLinkData> | undefined;
  submit: (input: { resolutionId: string; expectedRevision: number }) => Promise<MeetingWorkflowActionOutcome>;
  resubmit: (input: {
    resolutionId: string;
    predecessorWorkflowId: string;
    note: string;
    expectedRevision: number;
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
 * R3：generation + actionSeq + inFlight，与 `MeetingWorkflowLink` 的 actionGuard 同构——
 * 迟到成功返回 `{ stale: true }` 而不写 failure；父层应提示重新读取。
 * 幂等键在 scope.generation 内按 resolution+kind 缓存，成功或显式冲突后清除。
 */
export function useMeetingWorkflow(options: UseMeetingWorkflowOptions): UseMeetingWorkflow {
  const transport = createMeetingWorkflowTransport(options.transport);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<WorkflowFailureInfo | null>(null);
  const [staleSuccess, setStaleSuccess] = useState(false);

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

  const viewScope = `${options.userId ?? ""}\u0000${options.saveId}\u0000${options.meetingId}`;
  const prevScopeKey = useRef(viewScope);
  if (prevScopeKey.current !== viewScope) {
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
    keys.current.clear();
    setBusy(false);
    setFailure(null);
    setStaleSuccess(false);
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

  const runWrite = useCallback(async (
    keyId: string,
    operation: (scope: Scope, key: string) => Promise<MeetingWorkflowWriteResult>,
  ): Promise<MeetingWorkflowActionOutcome> => {
    const scope = scopeRef.current;
    if (!scope.userId) return { ok: false };
    if (inFlight.current) return { ok: false };

    const seq = ++actionSeq.current;
    const captured = { generation: scope.generation, seq };
    inFlight.current = true;
    setBusy(true);
    setFailure(null);
    setStaleSuccess(false);

    try {
      const key = keyFor(scope, keyId);
      const result = await operation(scope, key);

      if (scopeRef.current.generation !== captured.generation) {
        return { ok: false, stale: true };
      }
      if (!guard(captured)) {
        setStaleSuccess(true);
        return { ok: false, stale: true };
      }

      if (!result.ok) {
        const info = meetingWorkflowFailureInfo(result);
        setFailure(info);
        if (meetingWorkflowWriteRotatesIdempotencyKey(result)) {
          keys.current.delete(`${scope.generation}:${keyId}`);
        }
        return { ok: false, info };
      }

      if (!guard(captured)) {
        setStaleSuccess(true);
        return { ok: false, stale: true, link: result.link };
      }

      keys.current.delete(`${scope.generation}:${keyId}`);
      return { ok: true, link: result.link };
    } finally {
      if (guard(captured)) {
        inFlight.current = false;
        setBusy(false);
      } else if (scopeRef.current.generation === captured.generation) {
        inFlight.current = false;
        setBusy(false);
      }
    }
  }, [guard, keyFor]);

  const submit = useCallback(async (input: {
    resolutionId: string;
    expectedRevision: number;
  }): Promise<MeetingWorkflowActionOutcome> => {
    const keyId = scopedMeetingWorkflowKeyId(input.resolutionId, "submit", input.expectedRevision);
    return runWrite(keyId, (scope, key) =>
      transport.submit(
        {
          saveId: scope.saveId,
          meetingId: scope.meetingId,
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
  }): Promise<MeetingWorkflowActionOutcome> => {
    const keyId = scopedMeetingWorkflowKeyId(input.resolutionId, "resubmit", input.expectedRevision);
    return runWrite(keyId, (scope, key) =>
      transport.resubmit(
        {
          saveId: scope.saveId,
          meetingId: scope.meetingId,
          resolutionId: input.resolutionId,
          expectedRevision: input.expectedRevision,
          predecessorWorkflowId: input.predecessorWorkflowId,
          note: input.note,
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
    clearFailure: () => setFailure(null),
    clearStaleSuccess: () => setStaleSuccess(false),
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
