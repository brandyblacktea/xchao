"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import { useShowInnerVoice } from "@/lib/chat/use-show-inner-voice";
import {
  createMeetingDecree,
  newWorkflowIdempotencyKey,
  type DuplicateRiskItem,
  type MeetingDecreeSuccessData,
  type WorkflowApiResult,
} from "@/lib/workflow/client";
import { workflowStatusLabel } from "@/lib/workflow/ui";
import { useOralDecrees } from "@/lib/workflow/use-oral-decrees";

import { OralDecreePanel, type OralDecreeRoster } from "./oral-decree-panel";
import { StageTextBody } from "./stage-text";
import type {
  MeetingData,
  MeetingMessageData,
  MeetingParticipantData,
  MeetingPlayerMessageResultData,
  MeetingRoundData,
} from "./meeting-types";
import { MeetingParticipantStrip } from "./portrait-view";

/**
 * 会议主区（P2-2）。
 *
 * 只做「会议发言 → 纪要 → 决议草稿（待办理）」：
 * - 点名/一轮依次发言都由服务端轮次队列驱动；界面只负责触发下一位；
 * - 暂停/结束/取消后不再继续生成；
 * - 单条失败只重试该条；
 * - 纪要与决议候选分开展示，决议草稿明确标「待办理，尚未执行」。
 */
const STATUS_CN: Record<string, string> = {
  active: "进行中",
  paused: "已暂停",
  ended: "已结束",
  canceled: "已取消",
  closed: "已关闭",
  running: "待继续",
  generating: "生成中",
  done: "已完成",
  failed: "有失败",
};

interface DuplicateRiskModalState {
  resolutionId: string;
  risks: DuplicateRiskItem[];
  riskFingerprint: string;
}

interface DecreeErrorInfo {
  message: string;
  settingsLink?: boolean;
}

interface ResolutionWorkflowItem {
  id: string;
  status: string;
}

function getDuplicateRiskDetails(result: WorkflowApiResult<MeetingDecreeSuccessData>): {
  risks: DuplicateRiskItem[];
  riskFingerprint: string;
} | null {
  if (result.ok || result.status !== 409) return null;
  const data = result.data as Record<string, unknown> | undefined;
  const errorCode = result.errorCode ?? (data?.errorCode as string | undefined);
  if (
    errorCode === "DUPLICATE_RISK" &&
    Array.isArray(data?.risks) &&
    typeof data?.riskFingerprint === "string"
  ) {
    return {
      risks: data.risks as DuplicateRiskItem[],
      riskFingerprint: data.riskFingerprint,
    };
  }
  return null;
}

export function MeetingPanel({
  saveId,
  meetingId,
  onChanged,
  roster,
}: {
  saveId: string;
  meetingId: string;
  onChanged?: () => void;
  roster?: OralDecreeRoster;
}) {
  const [data, setData] = useState<MeetingData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [namedId, setNamedId] = useState("");
  /** 「显示心声」与单聊共用同一份偏好；关掉只隐藏心理活动，动作照常显示。 */
  const showInnerVoice = useShowInnerVoice();

  /** 皇上发言与点名回应状态 */
  const [playerText, setPlayerText] = useState("");
  const [selectedRespondents, setSelectedRespondents] = useState<string[]>([]);
  const [playerSpeechInFlight, setPlayerSpeechInFlight] = useState(false);
  const [playerSpeechError, setPlayerSpeechError] = useState<string | null>(null);
  const [playerSpeechIdempotencyKey, setPlayerSpeechIdempotencyKey] = useState<string | null>(null);
  const [optimisticPlayerMessage, setOptimisticPlayerMessage] = useState<MeetingMessageData | null>(null);
  const composing = useRef(false);

  const oral = useOralDecrees(saveId, meetingId);
  const [oralOpen, setOralOpen] = useState(false);
  const [decreeBusyResolutionId, setDecreeBusyResolutionId] = useState<string | null>(null);
  const [decreeError, setDecreeError] = useState<DecreeErrorInfo | null>(null);
  const [decreeNotice, setDecreeNotice] = useState<string | null>(null);
  const [duplicateRiskModal, setDuplicateRiskModal] = useState<DuplicateRiskModalState | null>(null);

  const storageKey = `xchao_meeting_decree_map:${saveId}:${meetingId}`;
  const [resolutionWorkflows, setResolutionWorkflows] = useState<Record<string, ResolutionWorkflowItem>>(() => {
    if (typeof window === "undefined") return {};
    try {
      const raw = sessionStorage.getItem(storageKey);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  });

  useEffect(() => {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(resolutionWorkflows));
    } catch {
      // ignore
    }
  }, [storageKey, resolutionWorkflows]);

  useEffect(() => {
    if (oral.drafts.length === 0) return;
    setResolutionWorkflows((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const [resId, item] of Object.entries(prev)) {
        const match = oral.drafts.find((d) => d.id === item.id);
        if (match && match.status !== item.status) {
          next[resId] = { id: match.id, status: match.status };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [oral.drafts]);

  const decreeSeqRef = useRef(0);
  const meetingIdRef = useRef(meetingId);
  const decreeInFlight = useRef(false);

  useEffect(() => {
    meetingIdRef.current = meetingId;
    setDecreeError(null);
    setDecreeNotice(null);
    setDuplicateRiskModal(null);
    setDecreeBusyResolutionId(null);
    decreeInFlight.current = false;
  }, [meetingId]);

  function findActiveDraftForResolution(resolutionId: string): { id: string; status: string } | null {
    const fromDrafts = oral.drafts.find(
      (d) => d.resolutionDraftId === resolutionId && d.status !== "withdrawn" && d.status !== "voided",
    );
    if (fromDrafts) return { id: fromDrafts.id, status: fromDrafts.status };

    const mapped = resolutionWorkflows[resolutionId];
    if (mapped) {
      const live = oral.drafts.find((d) => d.id === mapped.id);
      if (live) {
        if (live.status === "withdrawn" || live.status === "voided") return null;
        return { id: live.id, status: live.status };
      }
      if (mapped.status !== "withdrawn" && mapped.status !== "voided") {
        return mapped;
      }
      return null;
    }

    return null;
  }

  function mapAndSetDecreeError(result: WorkflowApiResult<MeetingDecreeSuccessData>): void {
    if (result.ok) return;

    if (result.network || result.status === 0) {
      setDecreeError({ message: result.error || "网络异常，请重试。" });
      return;
    }

    if (result.status === 404) {
      setDecreeError({ message: result.error || "决议不存在" });
      return;
    }

    if (result.status === 400) {
      setDecreeError({ message: result.error || "参数不合法" });
      return;
    }

    if (result.status === 409) {
      if (result.code === 3) {
        setDecreeError({ message: "同键在途，请稍候重试" });
        return;
      }
      setDecreeError({ message: result.error || "办理冲突，请稍候重试" });
      return;
    }

    if (result.status === 503) {
      const data = result.data as Record<string, unknown> | undefined;
      const reason = typeof data?.reason === "string" ? data.reason : null;
      if (reason === "not_configured") {
        setDecreeError({
          message: "未配置口谕起草模型，请前往",
          settingsLink: true,
        });
        return;
      }
      if (reason === "model_failed") {
        setDecreeError({
          message: result.error || "钦天监未能解析决议，模型调用失败，请重试。",
        });
        return;
      }
      if (reason === "invalid_output") {
        setDecreeError({
          message: result.error || "模型返回内容不合法，未创建草稿，请重试。",
        });
        return;
      }
      if (reason === "config_unavailable") {
        setDecreeError({
          message: result.error || "模型配置暂不可用，请前往「设置 → 模型」检查配置或稍后重试。",
        });
        return;
      }
      setDecreeError({
        message: result.error || "服务暂时不可用，请重试。",
      });
      return;
    }

    setDecreeError({ message: result.error || "成旨失败，请重试" });
  }

  async function executeCreateDecree(
    resolutionId: string,
    options?: {
      acknowledgeRisk?: boolean;
      riskFingerprint?: string;
    },
  ): Promise<void> {
    if (decreeInFlight.current) return;
    decreeInFlight.current = true;
    setDecreeBusyResolutionId(resolutionId);
    setDecreeError(null);
    setDecreeNotice(null);

    const seq = ++decreeSeqRef.current;
    const targetMeetingId = meetingId;
    const key = newWorkflowIdempotencyKey();

    try {
      const result = await createMeetingDecree(saveId, targetMeetingId, resolutionId, key, {
        acknowledgeRisk: options?.acknowledgeRisk,
        riskFingerprint: options?.riskFingerprint,
      });

      if (seq !== decreeSeqRef.current || targetMeetingId !== meetingIdRef.current) {
        return;
      }

      if (!result.ok) {
        const dup = getDuplicateRiskDetails(result);
        if (dup) {
          setDuplicateRiskModal({
            resolutionId,
            risks: dup.risks,
            riskFingerprint: dup.riskFingerprint,
          });
          return;
        }

        mapAndSetDecreeError(result);
        setDuplicateRiskModal(null);
        return;
      }

      setDuplicateRiskModal(null);
      const draft = result.data;

      if (draft.deduplicated && draft.status === "rejected") {
        setDecreeNotice("该决议已有被驳回的草稿，请在草稿栏修订重提");
      } else {
        setDecreeNotice(`已就决议「${draft.title}」生成成旨草稿。`);
      }

      setResolutionWorkflows((prev) => ({
        ...prev,
        [resolutionId]: { id: draft.id, status: draft.status },
      }));

      void oral.reload();
    } catch (err) {
      if (seq !== decreeSeqRef.current || targetMeetingId !== meetingIdRef.current) return;
      setDecreeError({
        message: err instanceof Error ? err.message : "成旨请求异常，请重试",
      });
    } finally {
      if (seq === decreeSeqRef.current && targetMeetingId === meetingIdRef.current) {
        decreeInFlight.current = false;
        setDecreeBusyResolutionId(null);
      }
    }
  }

  async function handleCreateDecree(resolutionId: string): Promise<void> {
    await executeCreateDecree(resolutionId);
  }

  async function handleConfirmDuplicateRisk(): Promise<void> {
    if (!duplicateRiskModal) return;
    const { resolutionId, riskFingerprint } = duplicateRiskModal;
    await executeCreateDecree(resolutionId, {
      acknowledgeRisk: true,
      riskFingerprint,
    });
  }

  function handleCancelDuplicateRisk(): void {
    setDuplicateRiskModal(null);
    setDecreeBusyResolutionId(null);
    decreeInFlight.current = false;
  }

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(`/api/saves/${saveId}/meetings/${meetingId}`);
      const body = (await response.json()) as { ok: boolean; data?: MeetingData; error?: string };
      if (!body.ok || !body.data) throw new Error(body.error ?? "读取会议失败");
      setData(body.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [saveId, meetingId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function post(path: string, payload?: unknown): Promise<{ data: MeetingData | null; ok: boolean; error: string | null }> {
    const response = await fetch(`/api/saves/${saveId}/meetings/${meetingId}${path}`, {
      method: "POST",
      headers: payload === undefined
        ? { "idempotency-key": newKey() }
        : { "content-type": "application/json", "idempotency-key": newKey() },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    const body = (await response.json()) as {
      ok: boolean;
      data?: MeetingData;
      error?: string;
    };
    if (body.data) {
      setData(body.data);
      onChanged?.();
    }
    return { data: body.data ?? null, ok: body.ok, error: body.error ?? null };
  }

  async function startRound(speakerIds?: string[]): Promise<void> {
    setBusy(speakerIds ? "named" : "start");
    setError(null);
    setNotice(null);
    try {
      const result = await post("/rounds", speakerIds ? { speakerIds } : {});
      if (!result.ok || !result.data?.startedRound) {
        setError(result.error ?? "开启轮次失败");
        return;
      }
      const started = result.data.startedRound;
      setNotice(
        `已开启第 ${started.roundNo} 轮。本轮最多 ${started.maxCalls} 次模型调用；` +
        "确认后点「下一位」或「自动说完本轮」。",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function namedSpeak(): Promise<void> {
    if (!namedId) return;
    if (canContinue && current) {
      setBusy("named");
      setError(null);
      setNotice(null);
      try {
        const result = await post(`/rounds/${current.roundNo}/next`, { speakerId: namedId });
        if (!result.ok) {
          setError(result.error ?? "点名发言失败");
        } else if (result.data?.speech?.status === "failed" && !result.data.speech.discarded) {
          setNotice(result.data.speech.notice ?? "点名发言失败，可在下方重试该条。");
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(null);
      }
      return;
    }
    await startRound([namedId]);
  }

  async function nextSpeeches(auto: boolean, initialData?: MeetingData): Promise<void> {
    let current: MeetingData | null = initialData ?? data;
    if (!current?.currentRound) return;
    setBusy(auto ? "auto" : "next");
    setError(null);
    try {
      // 自动一轮按服务端游标逐位生成；失败/暂停/结束立即停，不盲目重试。
      for (let guard = 0; guard < 50; guard += 1) {
        const round = current?.currentRound;
        if (!round || round.status !== "running" || round.remaining <= 0) break;
        const result = await post(`/rounds/${round.roundNo}/next`);
        if (!result.data) {
          setError(result.error ?? "生成发言失败");
          break;
        }
        current = result.data;
        if (result.data.speech?.status !== "done") {
          if (result.data.speech?.discarded) setNotice("会议已暂停/结束，晚到的回复已丢弃。");
          else if (result.data.speech?.notice) setNotice(result.data.speech.notice);
          break;
        }
        if (!auto) break;
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function sendPlayerSpeech(isRetry = false): Promise<void> {
    if (!data || data.meeting.status !== "active") return;
    const trimmed = isRetry && optimisticPlayerMessage ? optimisticPlayerMessage.body : playerText.trim();
    if (!trimmed || playerSpeechInFlight) return;

    const key = isRetry && playerSpeechIdempotencyKey ? playerSpeechIdempotencyKey : newWorkflowIdempotencyKey();
    setPlayerSpeechIdempotencyKey(key);
    setPlayerSpeechInFlight(true);
    setPlayerSpeechError(null);

    const currentMaxSeq = data.messages.reduce((max, m) => Math.max(max, m.seq), 0);
    const currentMaxRoundNo = data.rounds.reduce((max, r) => Math.max(max, r.roundNo), 0);
    const optimisticMsg: MeetingMessageData = {
      id: `temp-${Date.now()}`,
      role: "player",
      characterId: null,
      characterName: "皇上",
      body: trimmed,
      seq: currentMaxSeq + 1,
      roundNo: currentMaxRoundNo > 0 ? currentMaxRoundNo : 1,
      status: "done",
      error: null,
      createdAt: new Date().toISOString(),
    };
    setOptimisticPlayerMessage(optimisticMsg);

    try {
      const payload: { text: string; respondentIds?: string[]; expectedVersion?: number } = {
        text: trimmed,
        expectedVersion: data.meeting.version,
      };
      if (selectedRespondents.length > 0) {
        payload.respondentIds = selectedRespondents;
      }

      const response = await fetch(`/api/saves/${saveId}/meetings/${meetingId}/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": key,
        },
        body: JSON.stringify(payload),
      });

      const body = (await response.json()) as {
        ok: boolean;
        data?: MeetingPlayerMessageResultData;
        error?: string;
        code?: number;
      };

      if (!response.ok || !body.ok || !body.data) {
        const errorMsg = body.error || "发送发言失败";
        if (response.status === 409) {
          setOptimisticPlayerMessage(null);
          setPlayerSpeechError(errorMsg);
          void load();
          return;
        }
        if (response.status === 400) {
          setOptimisticPlayerMessage(null);
          setPlayerSpeechError(errorMsg);
          return;
        }
        setOptimisticPlayerMessage((prev) => (prev ? { ...prev, status: "failed", error: errorMsg } : null));
        setPlayerSpeechError(errorMsg);
        return;
      }

      setOptimisticPlayerMessage(null);
      setPlayerText("");
      setSelectedRespondents([]);
      setPlayerSpeechIdempotencyKey(null);
      setPlayerSpeechError(null);
      setData(body.data);
      onChanged?.();

      if (body.data.startedRound) {
        void nextSpeeches(true, body.data);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setOptimisticPlayerMessage((prev) => (prev ? { ...prev, status: "failed", error: msg } : null));
      setPlayerSpeechError(msg);
    } finally {
      setPlayerSpeechInFlight(false);
    }
  }

  async function retrySpeech(messageId: string): Promise<void> {
    setBusy(`retry:${messageId}`);
    setError(null);
    setNotice(null);
    try {
      const result = await post(`/messages/${messageId}/retry`);
      if (!result.ok) {
        setError(result.error ?? "重试失败");
      } else if (result.data?.speech?.body) {
        setNotice("这条发言已重试成功；同轮其他发言没有重跑。");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function setMeetingStatus(status: "paused" | "active" | "ended" | "canceled"): Promise<void> {
    if (!data) return;
    setBusy(`status:${status}`);
    setError(null);
    setNotice(null);
    try {
      const result = await post("/status", { status });
      if (!result.ok) setError(result.error ?? "会议状态更新失败");
      else if (status === "ended" || status === "canceled") setNotice("会议已结束；晚到的模型回复不会写入。");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function generateSummary(): Promise<void> {
    setBusy("summary");
    setError(null);
    setNotice(null);
    try {
      const result = await post("/summary");
      if (!result.ok) {
        setError(result.error ?? "纪要生成失败");
      } else if (result.data?.summaryRequest?.status === "done" || result.data?.summaryRequest?.status === "replayed") {
        setNotice("纪要已保存；来源发言 ID 已随纪要固定。");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function confirmCandidate(candidateId: string, body: string): Promise<void> {
    setBusy(`resolution:${candidateId}`);
    setError(null);
    setNotice(null);
    try {
      const result = await post("/resolutions", { candidateId, body });
      if (!result.ok) {
        setError(result.error ?? "确认决议草稿失败");
      } else {
        setNotice("已存为决议草稿：待办理，尚未执行。本期不掷骰、不调引擎、不推进。");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  if (loading) return <p className="text-sm text-[var(--color-ink-soft)]">正在读取会议…</p>;
  if (!data) {
    return (
      <div className="text-sm">
        <p role="alert" className="text-[var(--color-cinnabar)]">{error ?? "找不到该会议"}</p>
        <button type="button" onClick={() => void load()} className="mt-2 border border-[var(--color-gold)] px-3 py-1.5">重新读取</button>
      </div>
    );
  }

  const joined = data.participants.filter((p) => p.status === "joined");
  const current = data.currentRound;
  const canStart = current === null || ["done", "failed", "canceled"].includes(current.status);
  const canContinue = current?.status === "running" && current.remaining > 0;
  // 当前轮点名下一位时只列本轮尚未发言的人；开新轮时列全体 joined。
  const namedOptions = canContinue && current
    ? joined.filter((p) => current.queue.slice(current.cursor).includes(p.characterId))
    : joined;
  const active = data.meeting.status === "active";
  // 生成中仍允许暂停/结束，服务端会把晚到回复丢弃。
  const canInterrupt = busy === null || busy === "next" || busy === "auto";

  const hasUnfinishedRound =
    data.rounds.some((r) => ["running", "generating", "paused"].includes(r.status)) ||
    (current !== null && ["running", "generating", "paused"].includes(current.status));

  const roundNos = new Set(data.rounds.map((r) => r.roundNo));
  const unassignedMessages = data.messages.filter((m) => !roundNos.has(m.roundNo));

  return (
    <section aria-label={`会议：${data.meeting.title}`} className="space-y-5">
      <header className="border border-[var(--color-gold)]/40 p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-lg font-semibold tracking-widest">{data.meeting.title}</h2>
          <span className="flex items-baseline gap-2 text-xs text-[var(--color-ink-soft)]">
            {STATUS_CN[data.meeting.status] ?? data.meeting.status}
            {data.meeting.orgRevision !== null ? ` · 组织版本 ${data.meeting.orgRevision}` : " · 组织版本未启用"}
            <button type="button" onClick={() => void load()} disabled={busy !== null}
              className="underline disabled:opacity-40">刷新</button>
          </span>
        </div>
        <p className="mt-2 whitespace-pre-wrap text-sm text-[var(--color-ink-soft)]">
          {data.meeting.agenda || "（未另列议题）"}
        </p>
        <div className="mt-3 flex flex-wrap gap-2 text-xs">
          {!data.model.npcChat && (
            <span className="border-l-2 border-[var(--color-cinnabar)] pl-2 text-[var(--color-cinnabar)]">
              未配置角色对话模型：发言会保留为失败态。
              <Link href="/settings/llm" className="ml-1 underline">去设置</Link>
            </span>
          )}
          {!data.model.meetingSummary && (
            <span className="border-l-2 border-[var(--color-cinnabar)] pl-2 text-[var(--color-cinnabar)]">
              未配置会议纪要模型：纪要无法生成。
              <Link href="/settings/llm" className="ml-1 underline">去设置</Link>
            </span>
          )}
        </div>
      </header>

      <section aria-label="参会人" className="border border-[var(--color-gold)]/25 p-3">
        <h3 className="text-sm font-medium tracking-widest">参会人（入会快照 · 当前身份）</h3>
        {/* R15：对话框最上方横向排列参会者立绘缩略图，附姓名；同人兼任只显示一次，
            人多时横向滚动、手机端不撑出页面（overflow-x-auto + min-w-0）。 */}
        <div className="mt-2">
          <MeetingParticipantStrip
            saveId={saveId}
            participants={data.participants.map((p) => ({
              characterId: p.characterId,
              characterName: p.characterName,
              departed: p.departed,
            }))}
          />
        </div>
        <ul className="mt-2 space-y-2 text-sm">
          {data.participants.map((participant) => (
            <ParticipantLine key={participant.id} participant={participant} />
          ))}
        </ul>
      </section>

      <section aria-label="会议操作" className="border border-[var(--color-gold)]/25 p-3">
        <div className="flex flex-wrap items-end gap-3">
          <label className="text-sm">
            点名发言
            <select value={namedId} onChange={(e) => setNamedId(e.target.value)}
              disabled={!active || !canStart || busy !== null}
              className="mt-1 block border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1 text-sm">
              <option value="">（选参会人）</option>
              {namedOptions.map((p) => <option key={p.characterId} value={p.characterId}>{p.characterName}</option>)}
            </select>
          </label>
          <button type="button" disabled={!namedId || !active || (!canStart && !canContinue) || busy !== null}
            onClick={() => void namedSpeak()}
            className="border border-[var(--color-gold)]/60 px-3 py-1.5 text-sm disabled:opacity-40">
            {canContinue ? "点名下一位" : "点名并开一轮"}
          </button>
          <button type="button" disabled={!active || !canStart || busy !== null}
            onClick={() => void startRound()}
            className="border border-[var(--color-gold)] px-3 py-1.5 text-sm disabled:opacity-40">
            开启一轮依次发言
          </button>
          {canContinue && (
            <>
              <button type="button" disabled={busy !== null} onClick={() => void nextSpeeches(false)}
                className="border border-[var(--color-gold)]/60 px-3 py-1.5 text-sm disabled:opacity-40">
                下一位
              </button>
              <button type="button" disabled={busy !== null} onClick={() => void nextSpeeches(true)}
                className="border border-[var(--color-gold)] px-3 py-1.5 text-sm disabled:opacity-40">
                自动说完本轮
              </button>
            </>
          )}
          {active ? (
            <button type="button" disabled={!canInterrupt} onClick={() => void setMeetingStatus("paused")}
              className="border border-[var(--color-ink-soft)]/40 px-3 py-1.5 text-sm disabled:opacity-40">暂停</button>
          ) : data.meeting.status === "paused" ? (
            <button type="button" disabled={!canInterrupt} onClick={() => void setMeetingStatus("active")}
              className="border border-[var(--color-gold)]/60 px-3 py-1.5 text-sm disabled:opacity-40">继续会议</button>
          ) : null}
          {(active || data.meeting.status === "paused") && (
            <>
              <button type="button" disabled={!canInterrupt} onClick={() => void setMeetingStatus("ended")}
                className="border border-[var(--color-cinnabar)]/50 px-3 py-1.5 text-sm text-[var(--color-cinnabar)] disabled:opacity-40">结束</button>
              <button type="button" disabled={!canInterrupt} onClick={() => void setMeetingStatus("canceled")}
                className="px-3 py-1.5 text-sm text-[var(--color-ink-soft)] disabled:opacity-40">取消</button>
            </>
          )}
        </div>
        {current && (
          <p className="mt-2 text-xs text-[var(--color-ink-soft)]">
            第 {current.roundNo} 轮 · {STATUS_CN[current.status] ?? current.status} ·
            队列 {current.cursor}/{current.queue.length}，剩余 {current.remaining}；
            本轮最多 {current.maxCalls} 次模型调用。
          </p>
        )}
        {notice && <p className="mt-2 border-l-2 border-[var(--color-gold)] pl-2 text-sm text-[var(--color-ink-soft)]">{notice}</p>}
        {error && <p role="alert" className="mt-2 border-l-2 border-[var(--color-cinnabar)] pl-2 text-sm text-[var(--color-cinnabar)]">{error}</p>}
      </section>

      <section aria-label="会议发言" className="border border-[var(--color-gold)]/25 p-3">
        <h3 className="text-sm font-medium tracking-widest">发言（按轮次）</h3>
        {data.rounds.length === 0 && unassignedMessages.length === 0 && !optimisticPlayerMessage && (
          <p className="mt-2 text-sm text-[var(--color-ink-soft)]">尚未开始发言。</p>
        )}
        <div data-testid="meeting-messages" className="mt-2 min-w-0 space-y-4 overflow-x-hidden">
          {unassignedMessages.length > 0 && (
            <div className="space-y-2 border-b border-[var(--color-gold)]/20 pb-3">
              <p className="text-xs text-[var(--color-ink-soft)]">会中直谕／未开轮发言</p>
              <ul className="space-y-2">
                {unassignedMessages.map((message) => {
                  const isPlayer = message.role === "player";
                  const speakerName = isPlayer ? "皇上" : (message.characterName ?? message.characterId ?? "未知");
                  if (isPlayer) {
                    return (
                      <li key={message.id} className="flex flex-col items-end gap-1 text-sm" data-testid={`meeting-player-message-${message.id}`}>
                        <p className="text-xs text-[var(--color-ink-soft)]">
                          皇上 · 序号 {message.seq} · 第 {message.roundNo} 轮
                        </p>
                        <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-sm border border-[var(--color-gold)]/40 bg-[var(--color-gold)]/15 px-3 py-2 text-sm leading-6 [overflow-wrap:anywhere]">
                          <StageTextBody body={message.body} showInnerVoice={showInnerVoice} />
                        </div>
                      </li>
                    );
                  }
                  return (
                    <li key={message.id} className="text-sm">
                      <p className="text-xs text-[var(--color-ink-soft)]">
                        {speakerName} · 序号 {message.seq} · 第 {message.roundNo} 轮
                      </p>
                      <div className="mt-1 min-w-0 border-l-2 border-[var(--color-gold)]/35 pl-2 leading-6 [overflow-wrap:anywhere]">
                        <StageTextBody body={message.body} showInnerVoice={showInnerVoice} />
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {data.rounds.map((round) => (
            <RoundBlock key={round.id} round={round}
              messages={data.messages.filter((m) => m.roundNo === round.roundNo)}
              onRetry={(id) => void retrySpeech(id)} busy={busy}
              showInnerVoice={showInnerVoice} />
          ))}
          {optimisticPlayerMessage && (
            <div className="flex flex-col items-end gap-1 text-sm" data-testid="player-speech-bubble-optimistic">
              <p className="text-xs text-[var(--color-ink-soft)]">
                皇上（{optimisticPlayerMessage.status === "failed" ? "发送失败" : "发送中…"}）
              </p>
              <div
                className={`max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-sm border px-3 py-2 text-sm leading-6 [overflow-wrap:anywhere] ${
                  optimisticPlayerMessage.status === "failed"
                    ? "border-[var(--color-cinnabar)]/60 bg-[var(--color-cinnabar)]/10 text-[var(--color-cinnabar)]"
                    : "border-[var(--color-gold)]/40 bg-[var(--color-gold)]/15"
                }`}
              >
                <StageTextBody body={optimisticPlayerMessage.body} showInnerVoice={showInnerVoice} />
              </div>
              {optimisticPlayerMessage.status === "failed" && (
                <div className="flex items-center gap-2">
                  <span role="alert" className="text-xs text-[var(--color-cinnabar)]">发送失败</span>
                  <button
                    type="button"
                    data-testid="player-speech-retry"
                    onClick={() => void sendPlayerSpeech(true)}
                    className="border border-[var(--color-cinnabar)] px-2 py-0.5 text-xs text-[var(--color-cinnabar)]"
                  >
                    重发
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </section>

      <section aria-label="会议纪要与决议草稿" className="border border-[var(--color-gold)]/25 p-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-sm font-medium tracking-widest">纪要与决议草稿</h3>
          <button type="button" disabled={busy !== null || data.messages.every((m) => m.status !== "done")}
            onClick={() => void generateSummary()}
            className="border border-[var(--color-gold)]/60 px-3 py-1.5 text-sm disabled:opacity-40">
            {data.summary ? "已有纪要" : "生成纪要"}
          </button>
        </div>
        {!data.summary ? (
          <p className="mt-2 text-sm text-[var(--color-ink-soft)]">
            尚未生成纪要。纪要走 meeting_summary，未配置时请到
            <Link href="/settings/llm" className="mx-1 underline">/settings/llm</Link>
            配置主/备用模型。
          </p>
        ) : (
          <SummaryBlock data={data} busy={busy} onConfirm={(id, body) => void confirmCandidate(id, body)} />
        )}
        {data.resolutions.length > 0 && (
          <div className="mt-5">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h4 className="text-sm font-medium">决议草稿</h4>
              <button
                type="button"
                onClick={() => setOralOpen(true)}
                className="text-xs text-[var(--color-gold)] underline hover:opacity-80"
                data-testid="open-oral-panel"
              >
                口谕草稿{oral.drafts.length > 0 ? `（${oral.drafts.length}）` : ""}
              </button>
            </div>
            {decreeNotice && (
              <p
                role="status"
                className="mt-2 border-l-2 border-[var(--color-gold)] pl-2 text-sm text-[var(--color-ink-soft)]"
                data-testid="decree-notice"
              >
                {decreeNotice}
              </p>
            )}
            {decreeError && (
              <p
                role="alert"
                className="mt-2 border-l-2 border-[var(--color-cinnabar)] pl-2 text-sm text-[var(--color-cinnabar)]"
                data-testid="decree-error"
              >
                {decreeError.message}
                {decreeError.settingsLink && (
                  <Link href="/settings/llm" className="ml-1 underline" data-testid="decree-settings-link">
                    设置→模型
                  </Link>
                )}
              </p>
            )}
            <ul className="mt-2 space-y-2">
              {data.resolutions.map((draft) => {
                const activeDraft = findActiveDraftForResolution(draft.id);
                const isBusy = decreeBusyResolutionId === draft.id;
                return (
                  <li key={draft.id} className="border border-[var(--color-gold)]/30 p-2 text-sm">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="font-medium">{draft.title}</p>
                        <p className="mt-1 whitespace-pre-wrap text-[var(--color-ink-soft)]">{draft.body}</p>
                        <p className="mt-1 text-xs text-[var(--color-cinnabar)]">{draft.notice}（状态 {draft.status}）</p>
                        <p className="text-xs text-[var(--color-ink-soft)]">
                          来源发言：{draft.sourceMessageIds.map((id) => {
                            const msg = data.messages.find((m) => m.id === id);
                            if (msg?.role === "player") return `皇上（${id}）`;
                            if (msg?.characterName) return `${msg.characterName}（${id}）`;
                            return id;
                          }).join("、")} · 版本 {draft.version}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-2 self-start">
                        {activeDraft ? (
                          <div className="flex items-center gap-2 text-xs">
                            <span className="text-[var(--color-gold)]" data-testid={`decree-status-${draft.id}`}>
                              已成旨（{workflowStatusLabel(activeDraft.status)}）
                            </span>
                            <button
                              type="button"
                              data-testid={`open-decree-${draft.id}`}
                              onClick={() => setOralOpen(true)}
                              className="border border-[var(--color-gold)]/60 px-2 py-1 text-xs hover:bg-[var(--color-gold)]/10"
                            >
                              打开草稿
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            data-testid={`create-decree-${draft.id}`}
                            disabled={decreeInFlight.current || decreeBusyResolutionId !== null}
                            onClick={() => void handleCreateDecree(draft.id)}
                            className="border border-[var(--color-gold)] px-2.5 py-1 text-xs hover:bg-[var(--color-gold)]/10 disabled:opacity-40"
                          >
                            {isBusy ? "进行中" : "成旨"}
                          </button>
                        )}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </section>

      <section aria-label="皇上发言" data-testid="meeting-player-composer" className="border border-[var(--color-gold)]/25 p-3 space-y-3">
        <h3 className="text-sm font-medium tracking-widest">皇上发言（圣裁降谕）</h3>
        {!active && (
          <p data-testid="player-speech-inactive-notice" className="text-xs text-[var(--color-cinnabar)]">
            会议当前不是进行中，不能发言。
          </p>
        )}
        <div className="space-y-1">
          <span className="text-xs font-medium text-[var(--color-ink)]">点名回应（可选，留空则仅记录圣意）：</span>
          {hasUnfinishedRound && (
            <p role="alert" data-testid="player-speech-respondent-warning" className="text-xs text-[var(--color-cinnabar)]">
              已有一轮未结束，不能点名；可只发言，之后发言的大臣都能看到
            </p>
          )}
          <div data-testid="player-speech-respondents" className="flex flex-wrap gap-3 text-xs">
            {joined.map((p) => {
              const isChecked = selectedRespondents.includes(p.characterId);
              return (
                <label
                  key={p.characterId}
                  className={`inline-flex items-center gap-1.5 ${
                    hasUnfinishedRound || !active || playerSpeechInFlight ? "opacity-50 cursor-not-allowed" : "cursor-pointer"
                  }`}
                >
                  <input
                    type="checkbox"
                    data-testid={`player-speech-respondent-${p.characterId}`}
                    disabled={hasUnfinishedRound || !active || playerSpeechInFlight}
                    checked={isChecked}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      setSelectedRespondents((prev) =>
                        checked ? [...prev, p.characterId] : prev.filter((id) => id !== p.characterId),
                      );
                    }}
                  />
                  <span>{p.characterName}</span>
                </label>
              );
            })}
          </div>
        </div>

        <div className="space-y-1">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <textarea
              data-testid="player-speech-input"
              rows={2}
              value={playerText}
              disabled={!active || playerSpeechInFlight}
              onChange={(e) => setPlayerText(e.target.value)}
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={() => { composing.current = false; }}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || e.shiftKey) return;
                if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
                e.preventDefault();
                void sendPlayerSpeech();
              }}
              placeholder={active ? "皇上发言（动作写（）、心声写〔〕）…" : "会议当前不是进行中，不能发言"}
              className="min-h-[3.25rem] w-full flex-1 resize-none border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1.5 text-base leading-6 outline-none focus:border-[var(--color-gold)] disabled:opacity-40 sm:text-xs"
            />
            <button
              type="button"
              data-testid="player-speech-send"
              disabled={!playerText.trim() || !active || playerSpeechInFlight}
              onClick={() => void sendPlayerSpeech()}
              className="shrink-0 border border-[var(--color-gold)] px-4 py-2 text-sm disabled:opacity-40"
            >
              {playerSpeechInFlight ? "发送中…" : "发送发言"}
            </button>
          </div>
          <p data-testid="player-speech-hint" className="text-xs text-[var(--color-ink-soft)]">
            动作写全角圆括号（）、心理活动写〔〕，各最多一处约 30 字；上限 4000 字。回车发送，Shift+回车换行。
          </p>
          {playerSpeechError && (
            <p role="alert" data-testid="player-speech-error" className="text-xs text-[var(--color-cinnabar)]">
              {playerSpeechError}
            </p>
          )}
        </div>
      </section>

      <OralDecreePanel
        open={oralOpen}
        saveId={saveId}
        conversationId={meetingId}
        drafts={oral.drafts}
        loading={oral.loading}
        busy={oral.busy}
        failure={oral.failure}
        loadError={oral.loadError}
        onReload={() => void oral.reload()}
        onClose={() => setOralOpen(false)}
        onUpdate={async (draft, title, oracleText) => (await oral.update(draft, title, oracleText)).ok}
        onWithdraw={async (draft) => (await oral.withdraw(draft)).ok}
        onReject={async (draft) => (await oral.reject(draft)).ok}
        roster={roster}
      />

      {duplicateRiskModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="重复草稿办理确认"
          data-testid="duplicate-risk-dialog"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
        >
          <div className="w-full max-w-lg border border-[var(--color-gold)] bg-[var(--color-paper)] p-5 shadow-xl">
            <h3 className="text-base font-semibold text-[var(--color-cinnabar)]">
              存在重复草稿风险
            </h3>
            <p className="mt-2 text-sm text-[var(--color-ink-soft)]">
              检测到已有以下可能重复的活跃草稿，请确认是否仍要就此决议成旨：
            </p>
            <ul className="mt-3 max-h-60 space-y-2 overflow-y-auto" data-testid="duplicate-risk-list">
              {duplicateRiskModal.risks.map((item) => (
                <li key={item.id} className="border border-[var(--color-gold)]/40 p-2 text-xs">
                  <p className="font-medium text-[var(--color-ink)]">{item.title}</p>
                  <p className="mt-1 text-[var(--color-ink-soft)]">
                    状态：{workflowStatusLabel(item.status)}
                    <span className="mx-2">·</span>
                    创建时间：{item.createdAt ? new Date(item.createdAt).toLocaleString("zh-CN") : "未知"}
                  </p>
                </li>
              ))}
            </ul>
            <div className="mt-5 flex justify-end gap-3">
              <button
                type="button"
                onClick={handleCancelDuplicateRisk}
                className="border border-[var(--color-ink-soft)]/40 px-3 py-1.5 text-sm hover:bg-[var(--color-paper)]/80"
                data-testid="duplicate-risk-cancel"
              >
                取消
              </button>
              <button
                type="button"
                disabled={decreeInFlight.current || decreeBusyResolutionId !== null}
                onClick={() => void handleConfirmDuplicateRisk()}
                className="border border-[var(--color-cinnabar)] bg-[var(--color-cinnabar)] px-3 py-1.5 text-sm text-white hover:opacity-90 disabled:opacity-40"
                data-testid="duplicate-risk-confirm"
              >
                {decreeBusyResolutionId !== null ? "进行中" : "仍要办理"}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function ParticipantLine({ participant }: { participant: MeetingParticipantData }) {
  const snapshot = participant.posts.map((p) => `${p.org} · ${p.post}`).join("／") || "暂无在任岗位";
  const current = participant.currentPosts.map((p) => `${p.org} · ${p.post}`).join("／") || "暂无在任岗位";
  return (
    <li>
      <span className="font-medium">{participant.characterName}</span>
      <span className="ml-2 text-xs text-[var(--color-ink-soft)]">{snapshot}</span>
      {participant.departed && <span className="ml-2 text-xs text-[var(--color-cinnabar)]">已去职</span>}
      {!participant.departed && current !== snapshot && (
        <span className="ml-2 text-xs text-[var(--color-gold)]">当前身份：{current}（发言按当前职权）</span>
      )}
      {participant.status === "left" && <span className="ml-2 text-xs text-[var(--color-ink-soft)]">已离开</span>}
    </li>
  );
}

function RoundBlock({
  round,
  messages,
  onRetry,
  busy,
  showInnerVoice,
}: {
  round: MeetingRoundData;
  messages: MeetingMessageData[];
  onRetry: (id: string) => void;
  busy: string | null;
  showInnerVoice: boolean;
}) {
  return (
    <div>
      <p className="text-xs text-[var(--color-ink-soft)]">
        第 {round.roundNo} 轮 · {STATUS_CN[round.status] ?? round.status} ·
        已处理 {round.cursor}/{round.queue.length}
      </p>
      {messages.length === 0 && <p className="mt-1 text-sm text-[var(--color-ink-soft)]">本轮尚无发言。</p>}
      <ul className="mt-1 space-y-2">
        {messages.map((message) => {
          const isPlayer = message.role === "player";
          const speakerName = isPlayer ? "皇上" : (message.characterName ?? message.characterId ?? "未知");
          if (isPlayer) {
            return (
              <li key={message.id} className="flex flex-col items-end gap-1 text-sm" data-testid={`meeting-player-message-${message.id}`}>
                <p className="text-xs text-[var(--color-ink-soft)]">
                  皇上 · 序号 {message.seq} · 第 {message.roundNo} 轮
                </p>
                <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-sm border border-[var(--color-gold)]/40 bg-[var(--color-gold)]/15 px-3 py-2 text-sm leading-6 [overflow-wrap:anywhere]">
                  <StageTextBody body={message.body} showInnerVoice={showInnerVoice} />
                </div>
              </li>
            );
          }
          return (
            <li key={message.id} className="text-sm">
              <p className="text-xs text-[var(--color-ink-soft)]">
                {speakerName} · 序号 {message.seq} · 第 {message.roundNo} 轮
              </p>
              {message.status === "pending" ? (
                <p className="text-[var(--color-ink-soft)]">（正在生成…）</p>
              ) : message.status === "failed" ? (
                <div>
                  <p className="border-l-2 border-[var(--color-cinnabar)] pl-2 text-[var(--color-cinnabar)]">
                    发言失败：{message.error ?? "模型不可用"}
                  </p>
                  <button type="button" disabled={busy !== null}
                    onClick={() => onRetry(message.id)}
                    className="mt-1 border border-[var(--color-gold)]/50 px-2 py-0.5 text-xs disabled:opacity-40">
                    只重试这条发言
                  </button>
                </div>
              ) : (
                <div className="mt-1 min-w-0 border-l-2 border-[var(--color-gold)]/35 pl-2 leading-6 [overflow-wrap:anywhere]">
                  <StageTextBody body={message.body} showInnerVoice={showInnerVoice} />
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function SummaryBlock({
  data,
  busy,
  onConfirm,
}: {
  data: MeetingData;
  busy: string | null;
  onConfirm: (candidateId: string, body: string) => void;
}) {
  const summary = data.summary!;
  return (
    <div className="mt-3 space-y-4 text-sm">
      <p className="text-xs text-[var(--color-ink-soft)]">
        来源发言：{summary.sourceMessageIds.map((id) => {
          const msg = data.messages.find((m) => m.id === id);
          if (msg?.role === "player") return `皇上（${id}）`;
          if (msg?.characterName) return `${msg.characterName}（${id}）`;
          return id;
        }).join("、")}
        {summary.stale && <span className="ml-2 text-[var(--color-cinnabar)]">之后又有发言，纪要可能已落后。</span>}
      </p>
      <SummaryList title="意见" items={summary.opinions} messages={data.messages} />
      <SummaryList title="分歧" items={summary.disagreements} messages={data.messages} />
      <SummaryList title="待办" items={summary.todos} messages={data.messages} />
      <div>
        <h4 className="text-sm font-medium">决议候选（不是已执行命令）</h4>
        {summary.candidates.length === 0 ? (
          <p className="mt-1 text-[var(--color-ink-soft)]">没有候选。</p>
        ) : (
          <ul className="mt-2 space-y-2">
            {summary.candidates.map((candidate) => {
              const existing = data.resolutions.find((draft) => draft.candidateId === candidate.id);
              return (
                <li key={candidate.id} className="border border-[var(--color-gold)]/30 p-2">
                  <p className="font-medium">{candidate.title}</p>
                  <p className="mt-1 whitespace-pre-wrap text-[var(--color-ink-soft)]">{candidate.body}</p>
                  <p className="mt-1 text-xs text-[var(--color-ink-soft)]">
                    来源：{candidate.sourceMessageIds.map((id) => {
                      const msg = data.messages.find((m) => m.id === id);
                      if (msg?.role === "player") return `皇上（${id}）`;
                      if (msg?.characterName) return `${msg.characterName}（${id}）`;
                      return id;
                    }).join("、")}
                  </p>
                  {existing ? (
                    <p className="mt-2 text-xs text-[var(--color-cinnabar)]">已存为决议草稿：待办理，尚未执行。</p>
                  ) : (
                    <button type="button" disabled={busy !== null}
                      onClick={() => onConfirm(candidate.id, candidate.body)}
                      className="mt-2 border border-[var(--color-gold)]/60 px-2 py-1 text-xs disabled:opacity-40">
                      确认为决议草稿（待办理，尚未执行）
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

function SummaryList({
  title,
  items,
  messages,
}: {
  title: string;
  items: { text: string; sourceMessageIds: string[]; speaker?: string }[];
  messages: MeetingMessageData[];
}) {
  return (
    <div>
      <h4 className="text-sm font-medium">{title}</h4>
      {items.length === 0 ? (
        <p className="mt-1 text-[var(--color-ink-soft)]">无</p>
      ) : (
        <ul className="mt-1 list-disc space-y-1 pl-5">
          {items.map((item, index) => {
            let speaker = item.speaker;
            if (!speaker && item.sourceMessageIds.length > 0) {
              const matched = messages.find((m) => item.sourceMessageIds.includes(m.id));
              if (matched) {
                speaker = matched.role === "player" ? "皇上" : (matched.characterName ?? matched.characterId ?? "");
              }
            }
            if (speaker === "null" || speaker === "undefined") speaker = "";
            return (
              <li key={`${title}-${index}`}>
                {speaker && <span className="font-medium">{speaker}：</span>}
                {item.text}
                {item.sourceMessageIds.length > 0 && (
                  <span className="ml-2 text-xs text-[var(--color-ink-soft)]">
                    [来源 {item.sourceMessageIds.map((id) => {
                      const msg = messages.find((m) => m.id === id);
                      if (msg?.role === "player") return `皇上（${id}）`;
                      if (msg?.characterName) return `${msg.characterName}（${id}）`;
                      return id;
                    }).join("、")}]
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function newKey(): string {
  const bytes = new Uint8Array(8);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
