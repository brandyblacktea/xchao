"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";

import {
  approveWorkflowDraft,
  confirmWorkflowPayload,
  executeWorkflowDraft,
  newWorkflowIdempotencyKey,
  previewWorkflowPayload,
  updateWorkflowDraft,
  type WorkflowApiFailure,
  type WorkflowDraft,
  type WorkflowPayloadPreview,
} from "@/lib/workflow/client";

export type OralDecreeRosterItem = { name: string; post: string };
export type OralDecreeRoster = Record<string, string> | OralDecreeRosterItem[];
import {
  loadOralEditBuffers,
  safeSessionStorage,
  saveOralEditBuffers,
  type StoredEditBuffer,
} from "@/lib/workflow/edit-buffers";
import {
  approvedDraftNotice,
  describeExecutionResult,
  describeOrgPreview,
  draftActions,
  executionSuccessNotice,
  formatOpenOpHuman,
  formatOrgDraftBadge,
  isNoProposalDraft,
  NO_PROPOSAL_HINT,
  oracleValidationError,
  titleValidationError,
  WORKFLOW_ORACLE_TEXT_MAX,
  WORKFLOW_TITLE_MAX,
  workflowStatusLabel,
  type WorkflowFailureInfo,
} from "@/lib/workflow/ui";

/** 每条草稿的未保存编辑缓冲：切换/关闭/卸载后按会话持久化，只有显式放弃才删除。 */
type EditBuffer = StoredEditBuffer;

interface PayloadFlow {
  revision: number;
  oracleText: string;
  preview: WorkflowPayloadPreview;
  actionPayload?: Record<string, unknown>;
  previewPayloadFp: string;
  /** confirm 成功后才有；批准必须带它。 */
  confirmationToken?: string;
}

function payloadFailureMessage(result: WorkflowApiFailure): string {
  if (result.errorCode === "PREVIEW_STALE") return "拟执行内容已变化，请重新预览后再确认。";
  if (result.errorCode === "CONFIRMATION_REQUIRED") return "批准前必须先预览并确认拟执行内容。";
  if (result.errorCode === "CONFIRMATION_INVALID" || result.errorCode === "CONFIRMATION_EXPIRED") {
    return "确认已失效，请重新预览并确认拟执行内容。";
  }
  if (result.errorCode === "PAYLOAD_INVALID") {
    const dataObj = result.data && typeof result.data === "object" ? (result.data as Record<string, unknown>) : null;
    const dataReason = typeof dataObj?.reason === "string" && dataObj.reason.trim() ? dataObj.reason.trim() : null;
    const reason = result.reason ?? dataReason;
    return reason || result.error || "开放旨意校验未通过";
  }
  if (result.errorCode?.startsWith("PAYLOAD_")) {
    const missing = result.missing?.length ? `（缺少：${result.missing.join("、")}）` : "";
    return `${result.error}${missing}`;
  }
  return result.error;
}

function isDirty(buffer: EditBuffer): boolean {
  return buffer.title !== buffer.originalTitle || buffer.oracleText !== buffer.originalText;
}

/** 来源标注：A 线返回 sourceMode 优先；旧接口按 sourceMessageId 推断。 */
function draftSourceLabel(draft: WorkflowDraft): "本场成谕" | "本条成谕" {
  if (draft.sourceMode === "summon") return "本场成谕";
  if (draft.sourceMode === "single_message") return "本条成谕";
  return draft.sourceMessageId ? "本条成谕" : "本场成谕";
}

/**
 * 对话窗「口谕草稿」栏（C⑩）。
 *
 * 只起草、不执行；R10：待御览草稿必须先预览拟执行内容并显式确认，
 * 批准请求必须带确认 token；未确认不出现批准入口。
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
  saveId = "",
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
  roster,
}: {
  /** 面板是否可见；隐藏时保持挂载以保留未保存输入。 */
  open?: boolean;
  /** 存档与会话标识：未保存缓冲按它们写入 sessionStorage，关闭/切换后可恢复。 */
  saveId?: string;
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
  /** 在朝大臣名册（姓名+职务），用于开放旨意选择主办人 */
  roster?: OralDecreeRoster;
}) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const [buffers, setBuffers] = useState<Record<string, EditBuffer>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);
  /** sessionStorage 是否真的可用；失败时必须提示「仅内存」，不能宣称关闭重开不丢。 */
  const [storagePersistent, setStoragePersistent] = useState(true);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  /** R10：每稿的预览/确认状态；revision 或 oracleText 变化即失效。 */
  const [payloadFlows, setPayloadFlows] = useState<Record<string, PayloadFlow>>({});
  const [payloadBusy, setPayloadBusy] = useState<string | null>(null);
  const [payloadErrors, setPayloadErrors] = useState<Record<string, string>>({});
  const payloadInFlight = useRef<Set<string>>(new Set());

  /** R4：执行下旨状态与提示 */
  const [executeBusy, setExecuteBusy] = useState<string | null>(null);
  const [executionNotices, setExecutionNotices] = useState<Record<string, string>>({});
  const [executionErrors, setExecutionErrors] = useState<Record<string, string>>({});
  const executeInFlight = useRef<Set<string>>(new Set());

  /** C13：主办人选择与设置状态 */
  const [selectedActors, setSelectedActors] = useState<Record<string, string>>({});
  const [actorBusy, setActorBusy] = useState<string | null>(null);
  const [actorErrors, setActorErrors] = useState<Record<string, string>>({});
  const [actorRequired, setActorRequired] = useState<Record<string, boolean>>({});
  const [changingActor, setChangingActor] = useState<Record<string, boolean>>({});
  const [actorInvalidReasons, setActorInvalidReasons] = useState<Record<string, string>>({});
  const actorInFlight = useRef<Set<string>>(new Set());

  const rosterList = useMemo<OralDecreeRosterItem[]>(() => {
    if (!roster) return [];
    const entries: OralDecreeRosterItem[] = Array.isArray(roster)
      ? roster
      : Object.entries(roster).map(([name, post]) => ({ name, post }));
    const seen = new Set<string>();
    const list: OralDecreeRosterItem[] = [];
    for (const item of entries) {
      if (!item.name || seen.has(item.name)) continue;
      seen.add(item.name);
      list.push(item);
    }
    return list.sort((a, b) => (a.post || "").localeCompare(b.post || "", "zh") || a.name.localeCompare(b.name, "zh"));
  }, [roster]);

  useEffect(() => {
    if (open) closeRef.current?.focus();
  }, [open]);

  // 未保存缓冲按 saveId+conversationId 持久化：外层关闭对话/切会话/卸载都不丢。
  const storageKey = `${saveId}:${conversationId}`;
  const loadedScopeRef = useRef<{ saveId: string; conversationId: string } | null>(null);
  const buffersRef = useRef(buffers);
  useEffect(() => {
    buffersRef.current = buffers;
  }, [buffers]);

  // 缓冲变化时写回当前会话（换会话的瞬间还没重新载入，避免把旧缓冲写到新会话）。
  useEffect(() => {
    if (!loadedScopeRef.current || loadedScopeRef.current.saveId !== saveId
      || loadedScopeRef.current.conversationId !== conversationId) return;
    const result = saveOralEditBuffers(safeSessionStorage(), saveId, conversationId, buffers);
    setStoragePersistent(result.persistent);
    setStorageError(result.error);
  }, [buffers, saveId, conversationId]);

  // 会话切换/挂载：先把上一会话缓冲写回，再恢复本会话缓冲。
  useEffect(() => {
    const previous = loadedScopeRef.current;
    if (previous) {
      saveOralEditBuffers(safeSessionStorage(), previous.saveId, previous.conversationId, buffersRef.current);
    }
    loadedScopeRef.current = { saveId, conversationId };
    if (saveId && conversationId) {
      const loaded = loadOralEditBuffers(safeSessionStorage(), saveId, conversationId);
      setBuffers(loaded.buffers);
      setStoragePersistent(loaded.persistent);
      setStorageError(loaded.error);
    } else {
      setBuffers({});
      setStoragePersistent(true);
      setStorageError(null);
    }
    setEditingId(null);
    setLocalError(null);
    setDiscardOpen(false);
    setCopyNotice(null);
    setPayloadFlows({});
    setPayloadErrors({});
    setPayloadBusy(null);
    payloadInFlight.current.clear();
  }, [saveId, conversationId]);

  // 卸载（外层关闭对话）前兜底写回，保证再次打开能恢复。
  useEffect(() => () => {
    const scope = loadedScopeRef.current;
    if (scope) {
      saveOralEditBuffers(safeSessionStorage(), scope.saveId, scope.conversationId, buffersRef.current);
    }
  }, []);

  // 存储不可用且存在未保存缓冲：刷新/关标签页前让浏览器提示，不静默丢内容。
  useEffect(() => {
    if (storagePersistent) return;
    if (Object.keys(buffers).length === 0) return;
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [storagePersistent, buffers]);

  // R10：revision / oracleText / 状态变化后，旧预览与确认 token 一律失效。
  useEffect(() => {
    setPayloadFlows((prev) => {
      let changed = false;
      const next: Record<string, PayloadFlow> = { ...prev };
      for (const [id, flow] of Object.entries(prev)) {
        const current = drafts.find((draft) => draft.id === id);
        if (
          !current
          || current.status !== "awaiting_review"
          || current.revision !== flow.revision
          || current.oracleText !== flow.oracleText
        ) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setPayloadErrors((prev) => {
      let changed = false;
      const next: Record<string, string> = { ...prev };
      for (const id of Object.keys(prev)) {
        const current = drafts.find((draft) => draft.id === id);
        if (!current || current.status !== "awaiting_review") {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setActorRequired((prev) => {
      let changed = false;
      const next: Record<string, boolean> = { ...prev };
      for (const id of Object.keys(prev)) {
        const current = drafts.find((draft) => draft.id === id);
        if (!current || current.needsActor === false) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setChangingActor((prev) => {
      let changed = false;
      const next: Record<string, boolean> = { ...prev };
      for (const id of Object.keys(prev)) {
        const current = drafts.find((draft) => draft.id === id);
        if (!current || (current.status !== "draft" && current.status !== "awaiting_review")) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setActorInvalidReasons((prev) => {
      let changed = false;
      const next: Record<string, string> = { ...prev };
      for (const id of Object.keys(prev)) {
        const current = drafts.find((draft) => draft.id === id);
        if (!current || (current.status !== "draft" && current.status !== "awaiting_review")) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [drafts]);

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
  const missingBuffers = Object.entries(buffers).filter(
    ([id]) => !drafts.some((draft) => draft.id === id),
  );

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

  async function copyBuffer(buffer: EditBuffer): Promise<void> {
    setCopyNotice(null);
    try {
      await navigator.clipboard.writeText(`${buffer.title}\n${buffer.oracleText}`);
      setCopyNotice("已复制未保存内容");
    } catch {
      setCopyNotice("复制失败，请手动选择文本复制");
    }
  }

  async function previewPayload(draft: WorkflowDraft): Promise<void> {
    const operation = `preview:${draft.id}`;
    if (!saveId || payloadInFlight.current.has(operation)) return;
    payloadInFlight.current.add(operation);
    setPayloadBusy(operation);
    setPayloadErrors((prev) => ({ ...prev, [draft.id]: "" }));
    try {
      const result = await previewWorkflowPayload(saveId, draft.id, draft.revision);
      if (!result.ok) {
        if (
          result.errorCode === "PAYLOAD_INCOMPLETE" &&
          Array.isArray(result.missing) &&
          result.missing.includes("actor")
        ) {
          setActorRequired((prev) => ({ ...prev, [draft.id]: true }));
          setActorErrors((prev) => ({ ...prev, [draft.id]: result.error || "请先选择主办人。" }));
          setPayloadErrors((prev) => ({ ...prev, [draft.id]: "" }));
          return;
        }
        const dataObj = result.data && typeof result.data === "object" ? (result.data as Record<string, unknown>) : null;
        const dataReason = typeof dataObj?.reason === "string" && dataObj.reason.trim() ? dataObj.reason.trim() : null;
        const reason = result.reason ?? dataReason ?? (result.error && result.error.includes("主办须为在朝大臣") ? result.error : undefined);
        const errorCode = result.errorCode ?? (typeof dataObj?.errorCode === "string" ? dataObj.errorCode : undefined);
        if ((errorCode === "PAYLOAD_INVALID" || result.status === 400) && reason && reason.includes("主办须为在朝大臣")) {
          setActorInvalidReasons((prev) => ({ ...prev, [draft.id]: "主办人已被引擎拒绝，请重新选择" }));
        }
        if (result.status === 409) {
          setPayloadFlows((prev) => {
            const next = { ...prev };
            delete next[draft.id];
            return next;
          });
          onReload();
        }
        setPayloadErrors((prev) => ({ ...prev, [draft.id]: payloadFailureMessage(result) }));
        return;
      }
      if (result.data.kind !== "edict" && result.data.kind !== "apply") {
        setPayloadErrors((prev) => ({ ...prev, [draft.id]: "该草稿的拟执行载荷类型暂不支持预览。" }));
        return;
      }
      const previewData = result.data.preview;
      const estimate = previewData.estimate ?? result.data.estimate;
      const estimateVersion = previewData.estimateVersion ?? result.data.estimateVersion;
      setPayloadFlows((prev) => ({
        ...prev,
        [draft.id]: {
          revision: draft.revision,
          oracleText: draft.oracleText,
          preview: {
            ...previewData,
            ...(estimate ? { estimate } : {}),
            ...(estimateVersion !== undefined ? { estimateVersion } : {}),
          },
          actionPayload: result.data.actionPayload,
          previewPayloadFp: result.data.previewPayloadFp,
        },
      }));
    } finally {
      payloadInFlight.current.delete(operation);
      setPayloadBusy(null);
    }
  }

  async function confirmPayload(draft: WorkflowDraft): Promise<void> {
    const flow = payloadFlows[draft.id];
    if (!flow || !saveId) return;
    if (flow.revision !== draft.revision || flow.oracleText !== draft.oracleText) {
      setPayloadFlows((prev) => {
        const next = { ...prev };
        delete next[draft.id];
        return next;
      });
      setPayloadErrors((prev) => ({ ...prev, [draft.id]: "拟执行内容已变化，请重新预览后再确认。" }));
      return;
    }
    const isOrg = Boolean(
      flow.preview.trialRun ||
      (flow.actionPayload as any)?.proposal?.kind === "edict_org" ||
      draft.proposalKind === "edict_org"
    );
    if (isOrg) {
      const desc = describeOrgPreview(flow.preview, (flow.actionPayload as any)?.proposal);
      if (!desc.canApprove) {
        setPayloadErrors((prev) => ({ ...prev, [draft.id]: "试跑未通过，不可确认拟执行内容。" }));
        return;
      }
    }
    const operation = `confirm:${draft.id}`;
    if (payloadInFlight.current.has(operation)) return;
    payloadInFlight.current.add(operation);
    setPayloadBusy(operation);
    setPayloadErrors((prev) => ({ ...prev, [draft.id]: "" }));
    try {
      const result = await confirmWorkflowPayload(saveId, draft.id, draft.revision, flow.previewPayloadFp);
      if (!result.ok) {
        if (
          result.errorCode === "PAYLOAD_INCOMPLETE" &&
          Array.isArray(result.missing) &&
          result.missing.includes("actor")
        ) {
          setActorRequired((prev) => ({ ...prev, [draft.id]: true }));
          setActorErrors((prev) => ({ ...prev, [draft.id]: result.error || "请先选择主办人。" }));
          setPayloadErrors((prev) => ({ ...prev, [draft.id]: "" }));
          return;
        }
        const dataObj = result.data && typeof result.data === "object" ? (result.data as Record<string, unknown>) : null;
        const dataReason = typeof dataObj?.reason === "string" && dataObj.reason.trim() ? dataObj.reason.trim() : null;
        const reason = result.reason ?? dataReason ?? (result.error && result.error.includes("主办须为在朝大臣") ? result.error : undefined);
        const errorCode = result.errorCode ?? (typeof dataObj?.errorCode === "string" ? dataObj.errorCode : undefined);
        if ((errorCode === "PAYLOAD_INVALID" || result.status === 400) && reason && reason.includes("主办须为在朝大臣")) {
          setActorInvalidReasons((prev) => ({ ...prev, [draft.id]: "主办人已被引擎拒绝，请重新选择" }));
        }
        if (result.errorCode === "PREVIEW_STALE" || result.status === 409) {
          setPayloadFlows((prev) => {
            const next = { ...prev };
            delete next[draft.id];
            return next;
          });
          onReload();
        }
        setPayloadErrors((prev) => ({ ...prev, [draft.id]: payloadFailureMessage(result) }));
        return;
      }
      setPayloadFlows((prev) => {
        const current = prev[draft.id];
        if (!current) return prev;
        const previewData = result.data.preview;
        const estimate = previewData.estimate ?? result.data.estimate ?? current.preview.estimate;
        const estimateVersion = previewData.estimateVersion ?? result.data.estimateVersion ?? current.preview.estimateVersion;
        const trialRun = previewData.trialRun ?? result.data.trialRun ?? current.preview.trialRun;
        const undoBlocked = previewData.undoBlocked ?? result.data.undoBlocked ?? current.preview.undoBlocked;
        return {
          ...prev,
          [draft.id]: {
            ...current,
            preview: {
              ...previewData,
              ...(estimate ? { estimate } : {}),
              ...(estimateVersion !== undefined ? { estimateVersion } : {}),
              ...(trialRun !== undefined ? { trialRun } : {}),
              ...(undoBlocked !== undefined ? { undoBlocked } : {}),
            },
            actionPayload: result.data.actionPayload ?? current.actionPayload,
            previewPayloadFp: result.data.previewPayloadFp,
            confirmationToken: result.data.confirmationToken,
          },
        };
      });
    } finally {
      payloadInFlight.current.delete(operation);
      setPayloadBusy(null);
    }
  }

  async function approvePayload(draft: WorkflowDraft): Promise<void> {
    const flow = payloadFlows[draft.id];
    if (!flow) {
      setPayloadErrors((prev) => ({ ...prev, [draft.id]: "批准前必须先预览并确认拟执行内容。" }));
      return;
    }
    if (!flow.confirmationToken) {
      setPayloadErrors((prev) => ({ ...prev, [draft.id]: "批准前必须先预览并确认拟执行内容。" }));
      return;
    }
    if (flow.preview.kind !== "edict") {
      setPayloadErrors((prev) => ({ ...prev, [draft.id]: "该草稿不是旨意类，暂不在此界面批准。" }));
      return;
    }
    const isOrgApprove = Boolean(
      flow.preview.trialRun ||
      (flow.actionPayload as any)?.proposal?.kind === "edict_org" ||
      draft.proposalKind === "edict_org"
    );
    if (isOrgApprove) {
      const desc = describeOrgPreview(flow.preview, (flow.actionPayload as any)?.proposal);
      if (!desc.canApprove) {
        setPayloadErrors((prev) => ({ ...prev, [draft.id]: "试跑未通过，不可批准草稿。" }));
        return;
      }
    }
    const operation = `approve:${draft.id}`;
    if (payloadInFlight.current.has(operation) || !saveId) return;
    payloadInFlight.current.add(operation);
    setPayloadBusy(operation);
    setPayloadErrors((prev) => ({ ...prev, [draft.id]: "" }));
    try {
      const result = await approveWorkflowDraft(
        saveId,
        draft.id,
        draft.revision,
        flow.confirmationToken,
        newWorkflowIdempotencyKey(),
      );
      if (!result.ok) {
        if (
          result.errorCode === "PAYLOAD_INCOMPLETE" &&
          Array.isArray(result.missing) &&
          result.missing.includes("actor")
        ) {
          setActorRequired((prev) => ({ ...prev, [draft.id]: true }));
          setActorErrors((prev) => ({ ...prev, [draft.id]: result.error || "请先选择主办人。" }));
          setPayloadErrors((prev) => ({ ...prev, [draft.id]: "" }));
          return;
        }
        const dataObj = result.data && typeof result.data === "object" ? (result.data as Record<string, unknown>) : null;
        const dataReason = typeof dataObj?.reason === "string" && dataObj.reason.trim() ? dataObj.reason.trim() : null;
        const reason = result.reason ?? dataReason ?? (result.error && result.error.includes("主办须为在朝大臣") ? result.error : undefined);
        const errorCode = result.errorCode ?? (typeof dataObj?.errorCode === "string" ? dataObj.errorCode : undefined);
        if ((errorCode === "PAYLOAD_INVALID" || result.status === 400) && reason && reason.includes("主办须为在朝大臣")) {
          setActorInvalidReasons((prev) => ({ ...prev, [draft.id]: "主办人已被引擎拒绝，请重新选择" }));
        }
        if (
          result.errorCode === "CONFIRMATION_REQUIRED"
          || result.errorCode === "CONFIRMATION_INVALID"
          || result.errorCode === "CONFIRMATION_EXPIRED"
          || result.status === 409
        ) {
          setPayloadFlows((prev) => {
            const next = { ...prev };
            delete next[draft.id];
            return next;
          });
          if (result.status === 409) onReload();
        }
        setPayloadErrors((prev) => ({ ...prev, [draft.id]: payloadFailureMessage(result) }));
        return;
      }
      setPayloadFlows((prev) => {
        const next = { ...prev };
        delete next[draft.id];
        return next;
      });
      onReload();
    } finally {
      payloadInFlight.current.delete(operation);
      setPayloadBusy(null);
    }
  }

  async function submitActor(draft: WorkflowDraft): Promise<void> {
    const actor = selectedActors[draft.id];
    if (!actor || !saveId) return;
    const operation = `actor:${draft.id}`;
    if (actorInFlight.current.has(operation)) return;
    actorInFlight.current.add(operation);
    setActorBusy(draft.id);
    setActorErrors((prev) => ({ ...prev, [draft.id]: "" }));
    try {
      const key = newWorkflowIdempotencyKey();
      const result = await updateWorkflowDraft(
        saveId,
        draft.id,
        { expectedRevision: draft.revision, openActor: actor },
        key,
      );
      if (!result.ok) {
        setActorErrors((prev) => ({ ...prev, [draft.id]: result.error || "设置主办人失败" }));
        return;
      }
      setPayloadFlows((prev) => {
        const next = { ...prev };
        delete next[draft.id];
        return next;
      });
      setActorRequired((prev) => {
        const next = { ...prev };
        delete next[draft.id];
        return next;
      });
      setChangingActor((prev) => {
        const next = { ...prev };
        delete next[draft.id];
        return next;
      });
      setActorInvalidReasons((prev) => {
        const next = { ...prev };
        delete next[draft.id];
        return next;
      });
      onReload();
    } finally {
      actorInFlight.current.delete(operation);
      setActorBusy(null);
    }
  }

  async function executeDraft(draft: WorkflowDraft): Promise<void> {
    const operation = `execute:${draft.id}`;
    if (!saveId || executeInFlight.current.has(operation)) return;
    executeInFlight.current.add(operation);
    setExecuteBusy(draft.id);
    setExecutionErrors((prev) => ({ ...prev, [draft.id]: "" }));
    try {
      const result = await executeWorkflowDraft(saveId, draft.id, draft.revision);
      if (!result.ok) {
        let msg = result.error || "执行失败";
        if (result.status === 409) {
          if (
            result.code === 3 ||
            (typeof result.error === "string" && (result.error.includes("进行中") || result.error.includes("同键")))
          ) {
            msg = "请稍候重试";
          }
        }
        setExecutionErrors((prev) => ({ ...prev, [draft.id]: msg }));
        return;
      }
      const notice = executionSuccessNotice(result.data.execution?.pendingNotice);
      setExecutionNotices((prev) => ({ ...prev, [draft.id]: notice }));
      onReload();
    } finally {
      executeInFlight.current.delete(operation);
      setExecuteBusy(null);
    }
  }

  function renderPayloadPreview(draft: WorkflowDraft, flow: PayloadFlow) {
    const preview = flow.preview;
    const isOrgEdict = Boolean(
      preview.trialRun ||
      (flow.actionPayload as any)?.proposal?.kind === "edict_org" ||
      draft.proposalKind === "edict_org"
    );

    if (isOrgEdict) {
      const orgDesc = describeOrgPreview(preview, (flow.actionPayload as any)?.proposal);
      return (
        <div data-testid="oral-payload-preview" className="mt-2 space-y-2 border border-[var(--color-gold)]/30 bg-[var(--color-gold)]/5 p-2.5 text-xs">
          <div className="flex items-center justify-between border-b border-[var(--color-gold)]/20 pb-1.5">
            <span data-testid="oral-org-title" className="font-medium text-sm text-[var(--color-gold)]">
              {orgDesc.title}
            </span>
            {orgDesc.undoBlocked && (
              <span data-testid="oral-org-undo-blocked-badge" className="border border-[var(--color-cinnabar)]/40 px-1.5 py-0.5 text-[10px] text-[var(--color-cinnabar)]">
                不可收回
              </span>
            )}
          </div>

          {/* 事项（preview.text，逐项数额，不省略） */}
          <div data-testid="oral-org-matter" className="space-y-1 whitespace-pre-wrap [overflow-wrap:anywhere] text-[var(--color-ink)]">
            {orgDesc.lines.map((line, idx) => (
              <p key={idx}>{line}</p>
            ))}
          </div>

          {/* 主办人与加签人（有才显示，不猜） */}
          {(orgDesc.hostLine || orgDesc.cosignLine) && (
            <div data-testid="oral-org-officials" className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
              {orgDesc.hostLine && (
                <span data-testid="oral-org-host" className="font-medium text-[var(--color-ink)]">
                  {orgDesc.hostLine}
                </span>
              )}
              {orgDesc.cosignLine && (
                <span data-testid="oral-org-cosigner" className="text-[var(--color-ink-soft)]">
                  {orgDesc.cosignLine}
                </span>
              )}
            </div>
          )}

          {/* 引擎试跑结果文字（成功用中性色，拒办用醒目色并写明原因与修改提示，不可达/未经核对提示色） */}
          {orgDesc.trialLine && (
            <div
              data-testid="oral-org-trial"
              className={`p-2 text-xs border ${
                orgDesc.trialTone === "refused"
                  ? "border-[var(--color-cinnabar)]/40 bg-[var(--color-cinnabar)]/10 text-[var(--color-cinnabar)]"
                  : orgDesc.trialTone === "unverified"
                    ? "border-[var(--color-gold)]/40 bg-[var(--color-gold)]/10 text-[var(--color-gold)]"
                    : "border-[var(--color-ink-soft)]/20 bg-[var(--color-paper)] text-[var(--color-ink-soft)]"
              }`}
            >
              <p data-testid="oral-org-trial-text" className="font-medium">
                {orgDesc.trialLine}
              </p>
              {!orgDesc.canApprove && (
                <p data-testid="oral-org-refused-hint" className="mt-1 text-[11px] font-normal text-[var(--color-cinnabar)]">
                  可修改旨意后重提
                </p>
              )}
            </div>
          )}

          {/* 提示文案列表（固定提示、undoBlocked、unverified等） */}
          {orgDesc.notes.length > 0 && (
            <div data-testid="oral-org-notes" className="space-y-0.5 text-[10px] text-[var(--color-ink-soft)]">
              {orgDesc.notes.map((note, idx) => (
                <p key={idx} data-testid={`oral-org-note-${idx}`}>{note}</p>
              ))}
            </div>
          )}

          {flow.confirmationToken && (
            <p data-testid="oral-payload-confirmed" className="text-[var(--color-gold)]">
              已确认以上拟执行内容（{draft.revision} 版）。
            </p>
          )}
        </div>
      );
    }

    const estimate = preview.estimate;
    const estimateVersion = preview.estimateVersion;
    const isOpenEdict = Boolean(estimate || (preview.argv && preview.argv[0] === "open"));
    const actorText = preview.actor
      ? `${preview.actor}${preview.actorSource === "engine_default" ? "（由引擎默认）" : ""}`
      : preview.actorSource === "engine_default"
        ? "由引擎默认（台词未指定）"
        : "未指定";

    let openOps: Array<Record<string, unknown>> = [];
    if (isOpenEdict) {
      if (Array.isArray(preview.ops) && preview.ops.length > 0 && typeof preview.ops[0] === "object") {
        openOps = preview.ops as Array<Record<string, unknown>>;
      } else {
        const flowProposal = (flow.actionPayload as any)?.proposal;
        if (Array.isArray(flowProposal?.plan?.ops)) {
          openOps = flowProposal.plan.ops;
        } else if (preview.argv && preview.argv[0] === "open") {
          const planIdx = preview.argv.indexOf("--plan");
          const planArg = planIdx !== -1 ? preview.argv[planIdx + 1] : undefined;
          if (planArg) {
            try {
              const parsedPlan = JSON.parse(planArg);
              if (Array.isArray(parsedPlan?.ops)) {
                openOps = parsedPlan.ops;
              }
            } catch {}
          }
        }
      }
    }

    return (
      <div data-testid="oral-payload-preview" className="mt-2 space-y-1.5 border border-[var(--color-gold)]/30 p-2 text-xs">
        <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{preview.text}</p>
        {preview.input && preview.engine && (
          <p data-testid="oral-payload-amount">
            玩家输入：{preview.input.amount} {preview.input.unit}；引擎金额：{preview.engine.amount} {preview.engine.unit}
          </p>
        )}
        <p data-testid="oral-payload-actor">主办人：{actorText}</p>
        {!isOpenEdict && preview.argv && preview.argv.length > 0 && (
          <p data-testid="oral-payload-argv" className="whitespace-pre-wrap [overflow-wrap:anywhere]">
            argv 摘要：{preview.argv.join(" ")}
          </p>
        )}
        {!isOpenEdict && preview.ops && preview.ops.length > 0 && (
          <p data-testid="oral-payload-ops">ops 摘要：{preview.ops.length} 项（以确认载荷为准）</p>
        )}
        {isOpenEdict && openOps.length > 0 && (
          <div data-testid="oral-open-ops" className="mt-1 space-y-0.5">
            <p className="text-[10px] text-[var(--color-ink-soft)]">原语：</p>
            <ul className="space-y-0.5 text-xs text-[var(--color-ink-soft)]">
              {openOps.map((op, i) => (
                <li key={i} data-testid={`oral-open-op-${i}`}>
                  {formatOpenOpHuman(op)}
                </li>
              ))}
            </ul>
          </div>
        )}
        {estimate && (
          <div data-testid="oral-estimate-box" className="mt-2 space-y-1 border border-[var(--color-gold)]/30 bg-[var(--color-gold)]/5 p-2 text-xs">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <span>预估 DC{estimate.dc}</span>
              <span>代价 {estimate.cost}</span>
              <span>收益 {estimate.benefit}</span>
              <span>
                折减 {estimate.factor !== 1 ? `折 ${estimate.factor}${estimate.verdict === "折" ? "（收益过大，按守恒折减）" : ""}` : "无折减"}
              </span>
            </div>
            <p className={estimate.hurt && estimate.hurt.length > 0 ? "text-[var(--color-cinnabar)]" : "text-[var(--color-ink-soft)]"}>
              伤派系：{estimate.hurt && estimate.hurt.length > 0 ? estimate.hurt.join("、") : "无"}
            </p>
            <p className="text-[var(--color-ink-soft)]">
              递减提示：{estimate.repeat > 0 ? `同类六旬内已重复 ${estimate.repeat} 次（收益递减）` : "窗口内无重复"}
            </p>
            {estimate.isExtreme && (
              <p data-testid="oral-estimate-extreme" className="font-medium text-[var(--color-cinnabar)]">
                此旨为国本大计，批准后先开廷议，不会立即动工
              </p>
            )}
            {estimate.isShiwai && (
              <p data-testid="oral-estimate-shiwai" className="font-medium text-[var(--color-cinnabar)]">
                此旨涉世外，程序不判准驳，批准后挂待内阁票拟、司礼监批红，呈皇上裁定
              </p>
            )}
            <p className="text-[10px] text-[var(--color-ink-soft)]">
              估价仅供参考，实际由引擎结算时的世界决定
            </p>
            {estimateVersion !== undefined && (
              <p className="text-[10px] text-[var(--color-ink-soft)]">
                估价依据存档版本 {estimateVersion}
              </p>
            )}
          </div>
        )}
        {preview.notes?.filter((n) => !estimate || n !== "估价仅供参考，实际由引擎结算时的世界决定").map((note) => (
          <p key={note} className="text-[var(--color-ink-soft)]">{note}</p>
        ))}
        {flow.confirmationToken && (
          <p data-testid="oral-payload-confirmed" className="text-[var(--color-gold)]">
            已确认以上拟执行内容（{draft.revision} 版）。
          </p>
        )}
      </div>
    );
  }

  function renderEditor(draft: WorkflowDraft | null, buffer: EditBuffer) {
    // 草稿已进入终态（approved/rejected/withdrawn）：只读查看/复制，绝不改回可写。
    const terminal = draft !== null && !draftActions(draft.status).canEdit;
    return (
      <div className="mt-3 space-y-2">
        <label className="block text-xs">
          标题（最多 {WORKFLOW_TITLE_MAX} 字）
          <input
            value={buffer.title}
            maxLength={WORKFLOW_TITLE_MAX}
            disabled={busy !== null}
            readOnly={terminal}
            onChange={(event) => { if (!terminal) updateBuffer({ title: event.target.value }); }}
            data-testid="oral-edit-title"
            className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1 text-[16px] sm:text-xs"
          />
          <span className="text-[10px] text-[var(--color-ink-soft)]">{buffer.title.length}/{WORKFLOW_TITLE_MAX}</span>
        </label>
        <label className="block text-xs">
          口谕原文（最多 {WORKFLOW_ORACLE_TEXT_MAX} 字）
          <textarea
            value={buffer.oracleText}
            maxLength={WORKFLOW_ORACLE_TEXT_MAX}
            rows={4}
            disabled={busy !== null}
            readOnly={terminal}
            onChange={(event) => { if (!terminal) updateBuffer({ oracleText: event.target.value }); }}
            data-testid="oral-edit-text"
            className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1 text-[16px] sm:text-xs"
          />
          <span className="text-[10px] text-[var(--color-ink-soft)]">{buffer.oracleText.length}/{WORKFLOW_ORACLE_TEXT_MAX}</span>
        </label>
        {localError && <p role="alert" className="text-xs text-[var(--color-cinnabar)]">{localError}</p>}

        {terminal && draft && (
          <div data-testid="oral-edit-terminal"
            className="border-l-2 border-[var(--color-gold)] pl-2 text-xs text-[var(--color-ink-soft)]">
            <p>草稿状态已变为「{workflowStatusLabel(draft.status)}」，不可再编辑；未保存内容只能查看/复制或显式放弃。</p>
            <div className="mt-1 flex flex-wrap gap-2">
              <button type="button" data-testid="oral-edit-copy" onClick={() => void copyBuffer(buffer)}
                className="border border-[var(--color-gold)]/50 px-2 py-0.5">
                复制未保存内容
              </button>
              <button type="button" data-testid="oral-edit-terminal-discard" onClick={requestCancel}
                className="border border-[var(--color-cinnabar)]/50 px-2 py-0.5 text-[var(--color-cinnabar)]">
                放弃未保存修改
              </button>
            </div>
            {copyNotice && <p className="mt-1 text-[var(--color-gold)]">{copyNotice}</p>}
          </div>
        )}

        {!terminal && buffer.conflict && (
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

        {terminal ? (
          <div className="flex flex-wrap gap-2">
            <button type="button" data-testid="oral-edit-view-close" onClick={() => setEditingId(null)}
              className="border border-[var(--color-ink-soft)]/40 px-3 py-1 text-sm">
              完成查看
            </button>
          </div>
        ) : (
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
        )}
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
          只起草、不执行；修改即送审。未保存的修改按草稿分别保留。
          {storagePersistent
            ? "并会暂存到本会话：切换、关闭对话再打开都不会丢。"
            : "当前只能保留在本页面内存中：关闭对话/切换会话仍可恢复，但刷新或关闭标签页会丢失。"}
        </p>
        {!storagePersistent && storageError && (
          <div role="alert" data-testid="oral-storage-warning"
            className="mt-2 border-l-2 border-[var(--color-cinnabar)] pl-2 text-xs text-[var(--color-cinnabar)]">
            {storageError}
          </div>
        )}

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

        {missingBuffers.map(([id, buffer]) => (
          <div key={id} data-testid={`oral-orphan-${id}`}
            className="mt-3 border border-[var(--color-cinnabar)]/40 p-3 text-sm">
            <p className="font-medium text-[var(--color-cinnabar)]">草稿已不在列表中（未保存修改仍保留）</p>
            {editingId === id ? (
              <>
                <p className="mt-1 text-xs text-[var(--color-ink-soft)]">输入保留；刷新列表或显式放弃。</p>
                {renderEditor(null, buffer)}
              </>
            ) : (
              <>
                <p className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] text-[var(--color-ink-soft)]">
                  {buffer.title}｜{buffer.oracleText}
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <button type="button" data-testid={`oral-orphan-resume-${id}`}
                    onClick={() => { setEditingId(id); setLocalError(null); }}
                    className="border border-[var(--color-gold)]/50 px-2 py-0.5 text-xs">
                    恢复编辑
                  </button>
                  <button type="button" data-testid={`oral-orphan-discard-${id}`}
                    onClick={() => { setEditingId(id); setDiscardOpen(true); }}
                    className="border border-[var(--color-cinnabar)]/50 px-2 py-0.5 text-xs text-[var(--color-cinnabar)]">
                    放弃
                  </button>
                </div>
              </>
            )}
          </div>
        ))}

        {drafts.length > 0 ? (
          <ul className="mt-3 space-y-3">
            {drafts.map((draft) => {
              const actions = draftActions(draft.status);
              const editing = editingId === draft.id;
              const buffer = buffers[draft.id];
              const payloadFlow = payloadFlows[draft.id];
              const payloadError = payloadErrors[draft.id];
              const isUnverified = Boolean(draft.unverified);
              const hasRejectReason = draft.proposalKind === null && Boolean(draft.rejectReason && draft.rejectReason.trim());
              const isActorRequired = Boolean(draft.needsActor || actorRequired[draft.id]);
              const isChangingActor = Boolean(changingActor[draft.id]);
              const showActorSelect = isActorRequired || isChangingActor;
              const canChangeActor =
                draft.proposalKind === "edict_open" &&
                (draft.status === "draft" || draft.status === "awaiting_review") &&
                !draft.needsActor &&
                !isActorRequired &&
                !isChangingActor;
              const isNoProposal = isNoProposalDraft(draft);
              const isOrgDraft = Boolean(
                payloadFlow?.preview.trialRun ||
                (payloadFlow?.actionPayload as any)?.proposal?.kind === "edict_org" ||
                draft.proposalKind === "edict_org"
              );
              const orgDescription = payloadFlow && isOrgDraft
                ? describeOrgPreview(payloadFlow.preview, (payloadFlow.actionPayload as any)?.proposal)
                : null;
              const canApprovePayload = !isOrgDraft || (orgDescription ? orgDescription.canApprove : true);

              return (
                <li key={draft.id} data-testid={`oral-draft-${draft.id}`}
                  className="border border-[var(--color-gold)]/30 p-3 text-sm">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <p className="font-medium">{draft.title}</p>
                    <div className="flex flex-wrap items-baseline gap-2">
                      {draft.proposalKind === "edict_org" && (
                        <span
                          data-testid={`oral-org-badge-${draft.id}`}
                          className="border border-[var(--color-gold)]/40 bg-[var(--color-gold)]/10 px-1.5 py-0.5 text-[10px] text-[var(--color-gold)]"
                        >
                          {formatOrgDraftBadge({
                            ...draft,
                            actionPayload: payloadFlow?.actionPayload ?? (draft as any).actionPayload,
                          })}
                        </span>
                      )}
                      <span data-testid={`oral-source-${draft.id}`}
                        className="border border-[var(--color-gold)]/30 px-1.5 py-0.5 text-[10px] text-[var(--color-ink-soft)]">
                        {draftSourceLabel(draft)}
                      </span>
                      {isUnverified && (
                        <span
                          data-testid={`oral-unverified-${draft.id}`}
                          className="border border-[var(--color-cinnabar)]/40 px-1.5 py-0.5 text-[10px] text-[var(--color-cinnabar)]"
                        >
                          未校验
                        </span>
                      )}
                      <span className="text-xs text-[var(--color-gold)]">{workflowStatusLabel(draft.status)}</span>
                    </div>
                  </div>
                  <p className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] text-[var(--color-ink-soft)]">
                    {draft.oracleText}
                  </p>
                  {(draft.status === "awaiting_review" || draft.status === "draft") && (
                    <div className="mt-1 text-xs text-[var(--color-ink-soft)]">
                      <p>
                        {draft.status === "awaiting_review"
                          ? "待御览（先预览并确认拟执行内容，再批准）。"
                          : "草稿（可修改送审）。"}
                      </p>
                      {buffer ? (
                        <p data-testid={`oral-payload-blocked-${draft.id}`}>
                          有未保存修改：请先保存或放弃，再预览拟执行内容。
                        </p>
                      ) : !editing ? (
                        <div data-testid={`oral-payload-${draft.id}`} className="mt-2 space-y-2">
                          {hasRejectReason ? (
                            <p
                              role="alert"
                              data-testid={`oral-payload-rejected-${draft.id}`}
                              className="text-xs text-[var(--color-cinnabar)]"
                            >
                              此决议暂不能由系统执行：{draft.rejectReason}。可自行在回合里下旨办理。
                            </p>
                          ) : showActorSelect ? (
                            <div
                              data-testid={`oral-actor-select-box-${draft.id}`}
                              className="space-y-1.5 border border-[var(--color-gold)]/40 bg-[var(--color-gold)]/5 p-2 text-xs"
                            >
                              <div className="flex items-center justify-between">
                                <p
                                  data-testid={`oral-actor-prompt-${draft.id}`}
                                  className="font-medium text-[var(--color-gold)]"
                                >
                                  {isChangingActor ? "更换主办人" : "请先选择主办人"}
                                </p>
                                {isChangingActor && !isActorRequired && (
                                  <button
                                    type="button"
                                    data-testid={`oral-change-actor-cancel-${draft.id}`}
                                    onClick={() => setChangingActor((prev) => ({ ...prev, [draft.id]: false }))}
                                    className="text-xs text-[var(--color-ink-soft)] underline hover:opacity-80"
                                  >
                                    取消
                                  </button>
                                )}
                              </div>
                              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                                <select
                                  data-testid={`oral-actor-select-${draft.id}`}
                                  value={selectedActors[draft.id] ?? ""}
                                  disabled={actorBusy === draft.id || busy !== null || payloadBusy !== null}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setSelectedActors((prev) => ({ ...prev, [draft.id]: val }));
                                  }}
                                  className="w-full border border-[var(--color-ink-soft)]/40 bg-[var(--color-paper)] px-2 py-1.5 text-base text-[var(--color-ink-soft)] outline-none focus:border-[var(--color-gold)] disabled:opacity-40 sm:w-auto sm:text-xs"
                                >
                                  <option value="">请选择主办人</option>
                                  {rosterList.map((m) => (
                                    <option key={m.name} value={m.name}>
                                      {m.name}{m.post ? `（${m.post}）` : ""}
                                    </option>
                                  ))}
                                </select>
                                <button
                                  type="button"
                                  data-testid={`oral-actor-submit-${draft.id}`}
                                  disabled={
                                    !selectedActors[draft.id] ||
                                    actorBusy === draft.id ||
                                    busy !== null ||
                                    payloadBusy !== null
                                  }
                                  onClick={() => void submitActor(draft)}
                                  className="border border-[var(--color-gold)]/60 bg-[var(--color-gold)]/10 px-3 py-1.5 text-base disabled:opacity-40 sm:text-xs"
                                >
                                  {actorBusy === draft.id ? "设置中…" : "确定"}
                                </button>
                              </div>
                              {actorErrors[draft.id] && (
                                <p
                                  role="alert"
                                  data-testid={`oral-actor-error-${draft.id}`}
                                  className="text-xs text-[var(--color-cinnabar)]"
                                >
                                  {actorErrors[draft.id]}
                                </p>
                              )}
                            </div>
                          ) : isNoProposal ? (
                            <p
                              data-testid={`oral-payload-no-proposal-${draft.id}`}
                              className="text-xs text-[var(--color-ink-soft)] leading-relaxed"
                            >
                              {NO_PROPOSAL_HINT}
                            </p>
                          ) : (
                            <>
                              {canChangeActor && (
                                <div className="flex flex-wrap items-center gap-2">
                                  <button
                                    type="button"
                                    data-testid={`oral-change-actor-${draft.id}`}
                                    disabled={actorBusy === draft.id || busy !== null || payloadBusy !== null}
                                    onClick={() => {
                                      setChangingActor((prev) => ({ ...prev, [draft.id]: true }));
                                    }}
                                    className={`text-xs underline disabled:opacity-40 ${
                                      actorInvalidReasons[draft.id]
                                        ? "font-medium text-[var(--color-cinnabar)] ring-1 ring-[var(--color-cinnabar)] px-2 py-0.5"
                                        : "text-[var(--color-gold)] hover:opacity-80"
                                    }`}
                                  >
                                    更换主办人
                                  </button>
                                  {actorInvalidReasons[draft.id] && (
                                    <span
                                      data-testid={`oral-change-actor-hint-${draft.id}`}
                                      role="alert"
                                      className="text-xs text-[var(--color-cinnabar)]"
                                    >
                                      {actorInvalidReasons[draft.id]}
                                    </span>
                                  )}
                                </div>
                              )}

                              {!payloadFlow && (
                                <button type="button" data-testid={`oral-preview-${draft.id}`}
                                  disabled={payloadBusy !== null || busy !== null}
                                  onClick={() => void previewPayload(draft)}
                                  className="border border-[var(--color-gold)]/60 px-3 py-1 text-xs disabled:opacity-40">
                                  {payloadBusy === `preview:${draft.id}` ? "构建拟执行内容…" : "预览拟执行"}
                                </button>
                              )}

                              {payloadFlow && renderPayloadPreview(draft, payloadFlow)}

                              {payloadFlow && !payloadFlow.confirmationToken && (
                                <div className="flex flex-wrap gap-2">
                                  <button type="button" data-testid={`oral-confirm-payload-${draft.id}`}
                                    disabled={!canApprovePayload || payloadBusy !== null || busy !== null}
                                    onClick={() => void confirmPayload(draft)}
                                    className="border border-[var(--color-gold)]/60 bg-[var(--color-gold)]/10 px-3 py-1 text-xs disabled:opacity-40">
                                    {payloadBusy === `confirm:${draft.id}` ? "确认中…" : "确认以上拟执行内容"}
                                  </button>
                                  <button type="button" data-testid={`oral-repreview-${draft.id}`}
                                    disabled={payloadBusy !== null || busy !== null}
                                    onClick={() => void previewPayload(draft)}
                                    className="border border-[var(--color-ink-soft)]/40 px-3 py-1 text-xs disabled:opacity-40">
                                    重新预览
                                  </button>
                                </div>
                              )}

                              {draft.status === "awaiting_review" && payloadFlow?.confirmationToken && payloadFlow.preview.kind === "edict" && (
                                <div className="space-y-1.5">
                                  <button type="button" data-testid={`oral-approve-${draft.id}`}
                                    disabled={!canApprovePayload || payloadBusy !== null || busy !== null}
                                    onClick={() => void approvePayload(draft)}
                                    className="border border-[var(--color-cinnabar)]/60 bg-[var(--color-cinnabar)]/10 px-3 py-1 text-xs text-[var(--color-cinnabar)] disabled:opacity-40">
                                    {payloadBusy === `approve:${draft.id}` ? "批准中…" : "确认无误，批准"}
                                  </button>
                                  {(payloadFlow.preview.undoBlocked || orgDescription?.undoBlocked) && (
                                    <p
                                      data-testid={`oral-approve-undo-blocked-${draft.id}`}
                                      className="text-[11px] text-[var(--color-cinnabar)]"
                                    >
                                      批准后此项不可收回
                                    </p>
                                  )}
                                </div>
                              )}

                              {payloadFlow?.confirmationToken && payloadFlow.preview.kind !== "edict" && (
                                <p>该草稿的拟执行类型不是旨意类，暂不在此界面批准。</p>
                              )}

                              {payloadError && (
                                <p role="alert" data-testid={`oral-payload-error-${draft.id}`}
                                  className="text-[var(--color-cinnabar)]">
                                  {payloadError}
                                </p>
                              )}
                            </>
                          )}
                        </div>
                      ) : null}
                    </div>
                  )}

                  {draft.status === "approved" && (
                    <div
                      className="mt-1 space-y-1 text-xs text-[var(--color-ink-soft)]"
                      data-testid={`oral-approved-${draft.id}`}
                    >
                      {draft.executed ? (
                        <p data-testid={`oral-executed-${draft.id}`}>
                          {approvedDraftNotice(draft)}
                        </p>
                      ) : (
                        <p data-testid={`oral-approved-status-${draft.id}`}>
                          {approvedDraftNotice(draft)}
                        </p>
                      )}

                      {executionNotices[draft.id] && (
                        <p
                          data-testid={`oral-execution-notice-${draft.id}`}
                          className="text-[var(--color-gold)]"
                        >
                          {executionNotices[draft.id]}
                        </p>
                      )}

                      {!draft.executed && (
                        <div>
                          <button
                            type="button"
                            data-testid={`oral-execute-${draft.id}`}
                            disabled={executeBusy !== null || busy !== null || payloadBusy !== null}
                            onClick={() => void executeDraft(draft)}
                            className="border border-[var(--color-cinnabar)]/60 bg-[var(--color-cinnabar)]/10 px-3 py-1 text-xs text-[var(--color-cinnabar)] disabled:opacity-40"
                          >
                            {executeBusy === draft.id ? "执行中…" : "下旨执行"}
                          </button>
                        </div>
                      )}

                      {executionErrors[draft.id] && (
                        <p
                          role="alert"
                          data-testid={`oral-execute-error-${draft.id}`}
                          className="text-[var(--color-cinnabar)]"
                        >
                          {executionErrors[draft.id]}
                        </p>
                      )}
                    </div>
                  )}

                  {editing && buffer ? renderEditor(draft, buffer) : (
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      {buffer && !actions.canEdit && (
                        <div data-testid={`oral-terminal-buffer-${draft.id}`}
                          className="w-full border-l-2 border-[var(--color-gold)] pl-2 text-xs text-[var(--color-ink-soft)]">
                          <p>
                            草稿状态已变为「{workflowStatusLabel(draft.status)}」，有未保存修改；只能查看/复制或显式放弃。
                          </p>
                          <p className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere]">
                            {buffer.title}｜{buffer.oracleText}
                          </p>
                          <div className="mt-1 flex flex-wrap gap-2">
                            <button type="button" data-testid={`oral-terminal-view-${draft.id}`}
                              onClick={() => { setEditingId(draft.id); setLocalError(null); }}
                              className="border border-[var(--color-gold)]/50 px-2 py-0.5">
                              查看/复制
                            </button>
                            <button type="button" data-testid={`oral-terminal-copy-${draft.id}`}
                              onClick={() => void copyBuffer(buffer)}
                              className="border border-[var(--color-ink-soft)]/40 px-2 py-0.5">
                              复制
                            </button>
                            <button type="button" data-testid={`oral-terminal-discard-${draft.id}`}
                              onClick={() => { setEditingId(draft.id); setDiscardOpen(true); }}
                              className="border border-[var(--color-cinnabar)]/50 px-2 py-0.5 text-[var(--color-cinnabar)]">
                              放弃
                            </button>
                            {copyNotice && <span className="text-[var(--color-gold)]">{copyNotice}</span>}
                          </div>
                        </div>
                      )}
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
