"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import { useShowInnerVoice } from "@/lib/chat/use-show-inner-voice";
import { parseWorkflowLinksFromMeetingDetail } from "@/lib/meeting/meeting-workflow-api";
import { useMeetingWorkflow } from "@/lib/meeting/use-meeting-workflow";

import { StageTextBody } from "./stage-text";
import type {
  MeetingData,
  MeetingMessageData,
  MeetingParticipantData,
  MeetingRoundData,
  MeetingWorkflowLinkData,
} from "./meeting-types";
import { MeetingWorkflowLink } from "./meeting-workflow-link";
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

function normalizeMeetingData(raw: MeetingData): MeetingData {
  if (raw.workflowLinks === undefined || raw.workflowLinks === null) {
    return raw;
  }
  const links = parseWorkflowLinksFromMeetingDetail(raw.workflowLinks, {
    meetingId: raw.meeting.id,
    saveId: raw.meeting.saveId,
  });
  if (!links) {
    const { workflowLinks: _drop, ...rest } = raw;
    return rest;
  }
  return { ...raw, workflowLinks: links };
}

export function MeetingPanel({
  userId,
  saveId,
  meetingId,
  onChanged,
  /** A 的 P2 投影；A 未合并前不传，本面板不会自行请求或伪造 workflow。 */
  workflowLinks,
  onWorkflowSubmit,
  onWorkflowResubmit,
}: {
  /** 当前登录用户；A 集成时必须传入，用于 workflow 说明按用户隔离。 */
  userId?: string;
  saveId: string;
  meetingId: string;
  onChanged?: () => void;
  workflowLinks?: Record<string, MeetingWorkflowLinkData>;
  onWorkflowSubmit?: (input: { resolutionId: string; expectedRevision: number }) => void | Promise<void>;
  onWorkflowResubmit?: (input: {
    resolutionId: string;
    predecessorWorkflowId: string;
    note: string;
    expectedRevision: number;
  }) => void | Promise<void>;
}) {
  const [data, setData] = useState<MeetingData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  /** R4：每项操作的 finally 只释放自己 claim 的 busy，避免发言与暂停交错时旧 finally 提前解锁。 */
  /** R5：scope/卸载变更递增 token 使旧 claim 失效；不得重置为 0，也不得用 dataSeq 代替所有权。 */
  const meetingWorkflow = useMeetingWorkflow({ saveId, meetingId, userId });
  const busyTokenRef = useRef(0);
  const beginBusy = useCallback((label: string): number => {
    const token = ++busyTokenRef.current;
    setBusy(label);
    return token;
  }, []);
  const endBusy = useCallback((token: number): void => {
    if (busyTokenRef.current === token) setBusy(null);
  }, []);
  const [notice, setNotice] = useState<string | null>(null);
  const [namedId, setNamedId] = useState("");
  /** 跨会议/慢返回保护：旧请求不得覆盖当前会议。 */
  const loadAbort = useRef<AbortController | null>(null);
  /** 「显示心声」与单聊共用同一份偏好；关掉只隐藏心理活动，动作照常显示。 */
  const showInnerVoice = useShowInnerVoice();

  /**
   * R2：同一 user/save/meeting 的 A→B→A 也不能只靠 meetingId 相等。
   * scope 每次变化递增 epoch；卸载递增 instance；dataSeq 为所有读/写回包的
   * 统一序列。任何回包必须同时匹配 scope、epoch、instance 与当前 dataSeq。
   */
  const viewScope = `${userId ?? ""}\u0000${saveId}\u0000${meetingId}`;
  const scopeRef = useRef(viewScope);
  const scopeEpoch = useRef(0);
  if (scopeRef.current !== viewScope) {
    scopeRef.current = viewScope;
    scopeEpoch.current += 1;
  }
  const instanceRef = useRef(0);
  const dataSeq = useRef(0);
  const requestGuard = useCallback((captured: {
    scope: string;
    epoch: number;
    instance: number;
    seq: number;
  }): boolean => {
    return scopeRef.current === captured.scope
      && scopeEpoch.current === captured.epoch
      && instanceRef.current === captured.instance
      && dataSeq.current === captured.seq;
  }, []);

  useEffect(() => {
    instanceRef.current += 1;
    return () => {
      instanceRef.current += 1;
      dataSeq.current += 1;
      busyTokenRef.current += 1;
      loadAbort.current?.abort();
    };
  }, []);

  useEffect(() => {
    // scope 变化先让所有在途回包失效，再让 load 发新请求。
    dataSeq.current += 1;
    loadAbort.current?.abort();
    /** R5：旧 scope 的 busy claim 一并作废；token 单调递增，endBusy 仍按 token 相等保护。 */
    busyTokenRef.current += 1;
    setBusy(null);
  }, [viewScope]);

  const load = useCallback(async (): Promise<boolean> => {
    const captured = {
      scope: viewScope,
      epoch: scopeEpoch.current,
      instance: instanceRef.current,
      seq: ++dataSeq.current,
    };
    loadAbort.current?.abort();
    const controller = new AbortController();
    loadAbort.current = controller;
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(`/api/saves/${saveId}/meetings/${meetingId}`, { signal: controller.signal });
      const body = (await response.json()) as { ok: boolean; data?: MeetingData; error?: string };
      if (!requestGuard(captured)) return false;
      if (!body.ok || !body.data) throw new Error(body.error ?? "读取会议失败");
      setData(normalizeMeetingData(body.data));
      return true;
    } catch (err) {
      if (!requestGuard(captured)) return false;
      if (controller.signal.aborted) return false;
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      if (requestGuard(captured)) setLoading(false);
    }
  }, [saveId, meetingId, viewScope, requestGuard]);

  useEffect(() => {
    void load();
    return () => {
      // 让当前请求序号失效；卸载/依赖变化后旧回包一律丢弃。
      dataSeq.current += 1;
      loadAbort.current?.abort();
    };
  }, [load]);

  async function post(path: string, payload?: unknown): Promise<{
    data: MeetingData | null;
    ok: boolean;
    error: string | null;
    stale: boolean;
  }> {
    const captured = {
      scope: viewScope,
      epoch: scopeEpoch.current,
      instance: instanceRef.current,
      seq: ++dataSeq.current,
    };
    try {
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
      // 旧会议/旧实例/已被更新请求取代的回包不得写进当前会议。
      if (!requestGuard(captured)) {
        return { data: null, ok: false, error: null, stale: true };
      }
      if (body.data) {
        setData(normalizeMeetingData(body.data));
        onChanged?.();
      }
      return { data: body.data ?? null, ok: body.ok, error: body.error ?? null, stale: false };
    } catch (err) {
      // 晚到的网络失败同样不能污染已切换的会议；调用方按 stale 静默返回。
      if (!requestGuard(captured)) {
        return { data: null, ok: false, error: null, stale: true };
      }
      throw err;
    }
  }

  async function startRound(speakerIds?: string[]): Promise<void> {
    const token = beginBusy(speakerIds ? "named" : "start");
    setError(null);
    setNotice(null);
    try {
      const result = await post("/rounds", speakerIds ? { speakerIds } : {});
      if (result.stale) return;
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
      endBusy(token);
    }
  }

  async function namedSpeak(): Promise<void> {
    if (!namedId) return;
    if (canContinue && current) {
      const token = beginBusy("named");
      setError(null);
      setNotice(null);
      try {
        const result = await post(`/rounds/${current.roundNo}/next`, { speakerId: namedId });
        if (result.stale) return;
        if (!result.ok) {
          setError(result.error ?? "点名发言失败");
        } else if (result.data?.speech?.status === "failed" && !result.data.speech.discarded) {
          setNotice(result.data.speech.notice ?? "点名发言失败，可在下方重试该条。");
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        endBusy(token);
      }
      return;
    }
    await startRound([namedId]);
  }

  async function nextSpeeches(auto: boolean): Promise<void> {
    if (!data?.currentRound) return;
    const token = beginBusy(auto ? "auto" : "next");
    setError(null);
    try {
      let current: MeetingData | null = data;
      // 自动一轮按服务端游标逐位生成；失败/暂停/结束立即停，不盲目重试。
      for (let guard = 0; guard < 50; guard += 1) {
        const round = current?.currentRound;
        if (!round || round.status !== "running" || round.remaining <= 0) break;
        const result = await post(`/rounds/${round.roundNo}/next`);
        if (result.stale) break;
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
      endBusy(token);
    }
  }

  async function retrySpeech(messageId: string): Promise<void> {
    const token = beginBusy(`retry:${messageId}`);
    setError(null);
    setNotice(null);
    try {
      const result = await post(`/messages/${messageId}/retry`);
      if (result.stale) return;
      if (!result.ok) {
        setError(result.error ?? "重试失败");
      } else if (result.data?.speech?.body) {
        setNotice("这条发言已重试成功；同轮其他发言没有重跑。");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      endBusy(token);
    }
  }

  async function setMeetingStatus(status: "paused" | "active" | "ended" | "canceled"): Promise<void> {
    if (!data) return;
    const token = beginBusy(`status:${status}`);
    setError(null);
    setNotice(null);
    try {
      const result = await post("/status", { status });
      if (result.stale) return;
      if (!result.ok) setError(result.error ?? "会议状态更新失败");
      else if (status === "ended" || status === "canceled") setNotice("会议已结束；晚到的模型回复不会写入。");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      endBusy(token);
    }
  }

  async function generateSummary(): Promise<void> {
    const token = beginBusy("summary");
    setError(null);
    setNotice(null);
    try {
      const result = await post("/summary");
      if (result.stale) return;
      if (!result.ok) {
        setError(result.error ?? "纪要生成失败");
      } else if (result.data?.summaryRequest?.status === "done" || result.data?.summaryRequest?.status === "replayed") {
        setNotice("纪要已保存；来源发言 ID 已随纪要固定。");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      endBusy(token);
    }
  }

  async function confirmCandidate(candidateId: string, body: string): Promise<void> {
    const token = beginBusy(`resolution:${candidateId}`);
    setError(null);
    setNotice(null);
    try {
      const result = await post("/resolutions", { candidateId, body });
      if (result.stale) return;
      if (!result.ok) {
        setError(result.error ?? "确认决议草稿失败");
      } else {
        setNotice("已存为决议草稿：待办理，尚未执行。本期不掷骰、不调引擎、不推进。");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      endBusy(token);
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

  // A 的 P2 投影可由会议详情字段或父层注入；未接入时两者都为空，不渲染动作。
  const links = workflowLinks ?? data.workflowLinks;
  const sourceVersionFor = (resolutionId: string): number => {
    const fromLink = links?.[resolutionId]?.source.resolutionVersion;
    if (typeof fromLink === "number") return fromLink;
    const draft = data.resolutions.find((r) => r.id === resolutionId);
    return draft?.version ?? 0;
  };
  const workflowSubmit =
    onWorkflowSubmit
    ?? (meetingWorkflow.apiAvailable
      ? async (input: { resolutionId: string; expectedRevision: number }) => {
          const outcome = await meetingWorkflow.submit({
            ...input,
            sourceResolutionVersion: sourceVersionFor(input.resolutionId),
          });
          if (outcome.stale) return;
          if (outcome.needsReconciliation) {
            setNotice(meetingWorkflow.failure?.message ?? "请先对账或放弃上次请求。");
            return;
          }
          if (outcome.ok) {
            void load();
          }
        }
      : undefined);
  const workflowResubmit =
    onWorkflowResubmit
    ?? (meetingWorkflow.apiAvailable
      ? async (input: {
          resolutionId: string;
          predecessorWorkflowId: string;
          note: string;
          expectedRevision: number;
        }) => {
          const outcome = await meetingWorkflow.resubmit({
            ...input,
            sourceResolutionVersion: sourceVersionFor(input.resolutionId),
          });
          if (outcome.stale) return;
          if (outcome.needsReconciliation) {
            setNotice(meetingWorkflow.failure?.message ?? "请先对账或放弃上次请求。");
            return;
          }
          if (outcome.ok) {
            void load();
          }
        }
      : undefined);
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
        {data.rounds.length === 0 && <p className="mt-2 text-sm text-[var(--color-ink-soft)]">尚未开始发言。</p>}
        <div data-testid="meeting-messages" className="mt-2 min-w-0 space-y-4 overflow-x-hidden">
          {data.rounds.map((round) => (
            <RoundBlock key={round.id} round={round}
              messages={data.messages.filter((m) => m.roundNo === round.roundNo)}
              onRetry={(id) => void retrySpeech(id)} busy={busy}
              showInnerVoice={showInnerVoice} />
          ))}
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
            <h4 className="text-sm font-medium">决议草稿</h4>
            {meetingWorkflow.apiAvailable && meetingWorkflow.pendingWrite && (
              <div
                role="alert"
                className="mt-2 border border-[var(--color-cinnabar)]/40 bg-[var(--color-paper)] p-2 text-xs text-[var(--color-ink-soft)]"
              >
                <p>上次 workflow 提交结果未知，可能已在服务端完成。请先「重新读取」对账；若要修改说明后再提交，请先放弃上次请求（勿换幂等键冒充新操作）。</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="border border-[var(--color-gold)] px-2 py-1"
                    onClick={() => {
                      void (async () => {
                        const ok = await load();
                        if (ok) {
                          meetingWorkflow.reconcilePendingWrite();
                          setNotice(null);
                        } else {
                          setNotice("读取失败，无法确认对账；请检查网络后重试，勿在未确认状态下清除待对账。");
                        }
                      })();
                    }}
                  >
                    已对账，可重试同内容
                  </button>
                  <button
                    type="button"
                    className="border border-[var(--color-gold)] px-2 py-1"
                    onClick={() => meetingWorkflow.abandonPendingWrite()}
                  >
                    放弃上次请求
                  </button>
                </div>
              </div>
            )}
            <ul className="mt-2 space-y-2">
              {data.resolutions.map((draft) => (
                <li key={draft.id} className="border border-[var(--color-gold)]/30 p-2 text-sm">
                  <p className="font-medium">{draft.title}</p>
                  <p className="mt-1 whitespace-pre-wrap text-[var(--color-ink-soft)]">{draft.body}</p>
                  <p className="mt-1 text-xs text-[var(--color-cinnabar)]">{draft.notice}（状态 {draft.status}）</p>
                  <p className="text-xs text-[var(--color-ink-soft)]">
                    来源发言：{draft.sourceMessageIds.join("、")} · 版本 {draft.version}
                  </p>
                  {links?.[draft.id] && userId && (
                    <MeetingWorkflowLink
                      userId={userId}
                      saveId={saveId}
                      meetingId={meetingId}
                      resolution={draft}
                      link={links[draft.id]}
                      busy={busy !== null}
                      onSubmit={workflowSubmit}
                      onResubmit={workflowResubmit}
                      onRefresh={() => void load()}
                    />
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>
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
        {messages.map((message) => (
          <li key={message.id} className="text-sm">
            <p className="text-xs text-[var(--color-ink-soft)]">
              {message.characterName ?? message.characterId ?? "未知"} · 序号 {message.seq} · 第 {message.roundNo} 轮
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
                {message.role === "character" ? (
                  <StageTextBody body={message.body} showInnerVoice={showInnerVoice} />
                ) : (
                  <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{message.body}</p>
                )}
              </div>
            )}
          </li>
        ))}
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
        来源发言：{summary.sourceMessageIds.join("、")}
        {summary.stale && <span className="ml-2 text-[var(--color-cinnabar)]">之后又有发言，纪要可能已落后。</span>}
      </p>
      <SummaryList title="意见" items={summary.opinions} />
      <SummaryList title="分歧" items={summary.disagreements} />
      <SummaryList title="待办" items={summary.todos} />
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
                  <p className="mt-1 text-xs text-[var(--color-ink-soft)]">来源：{candidate.sourceMessageIds.join("、")}</p>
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

function SummaryList({ title, items }: { title: string; items: { text: string; sourceMessageIds: string[] }[] }) {
  return (
    <div>
      <h4 className="text-sm font-medium">{title}</h4>
      {items.length === 0 ? (
        <p className="mt-1 text-[var(--color-ink-soft)]">无</p>
      ) : (
        <ul className="mt-1 list-disc space-y-1 pl-5">
          {items.map((item, index) => (
            <li key={`${title}-${index}`}>
              {item.text}
              {item.sourceMessageIds.length > 0 && (
                <span className="ml-2 text-xs text-[var(--color-ink-soft)]">[来源 {item.sourceMessageIds.join("、")}]</span>
              )}
            </li>
          ))}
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
