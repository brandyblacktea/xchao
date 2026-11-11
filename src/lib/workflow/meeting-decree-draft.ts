/**
 * 会议决议成旨服务（T07-P2 A⑫ · 委员会裁决第三节与 SPEC §4.13）。
 *
 * 照抄召见成谕（0014）模式：
 * 1. 锁序：在任何行锁之外调用 runTask("story_interpret")；
 * 2. 插入草稿：使用 ON CONFLICT DO NOTHING，冲突交给唯一索引处理并返回已有记录；
 * 3. 起草不写世界、不锁存档行、不动 save.version；
 * 4. 「可能重复」只是提示：
 *    - 查同一会议下任何非 withdrawn 的会议来源工作流；
 *    - 查来源消息与本决议 sourceMessageIds 有交集的工作流（voided 也算，withdrawn 排除）；
 *    - 命中回 409 DUPLICATE_RISK，带命中清单与 sha256 指纹；
 *    - 玩家确认后带 acknowledgeRisk: true 与匹配指纹重发方可放行。
 */

import { createHash } from "node:crypto";
import { and, eq, inArray, notInArray } from "drizzle-orm";

import {
  routeAvailability,
  runTask as realRunTask,
  type RouteAvailability,
  type TaskOutput,
} from "@/ai/runTask";
import {
  governanceWorkflow,
  message,
  resolutionDraft,
  type GovernanceWorkflowRow,
  type ResolutionDraftRow,
} from "@/db/schema";
import type { Tx } from "@/engine-client/dir";
import {
  isPlainObject,
  isUuid,
  ModelInterpretError,
  ModelInterpretOutputError,
  ModelNotConfiguredError,
  validateActionPayload,
  validateOracleText,
  validateTitle,
  WorkflowError,
  WorkflowNotFoundError,
  WorkflowValidationError,
} from "@/lib/workflow/draft";
import { buildStoryInterpretPrompt } from "@/prompts/story-interpret";
import { loadStoryInterpretContext } from "./story-interpret-context";

export interface DuplicateRiskItem {
  id: string;
  title: string;
  status: string;
  createdAt: string;
}

export class DuplicateRiskError extends WorkflowError {
  constructor(
    public readonly risks: DuplicateRiskItem[],
    public readonly riskFingerprint: string,
    message = "DUPLICATE_RISK",
  ) {
    super(message, 409, 409, {
      errorCode: "DUPLICATE_RISK",
      risks,
      riskFingerprint,
    });
    this.name = "DuplicateRiskError";
  }
}

/** 对命中项的 id 与状态排序后取 sha256 */
export function computeRiskFingerprint(items: DuplicateRiskItem[]): string {
  const sorted = [...items].sort((a, b) => a.id.localeCompare(b.id) || a.status.localeCompare(b.status));
  const raw = sorted.map((item) => `${item.id}:${item.status}`).join("\n");
  return createHash("sha256").update(raw).digest("hex");
}

import { mapPayloadFromModel } from "@/lib/workflow/model-payload";

export interface CreateMeetingResolutionDecreeInput {
  saveId: string;
  userId: string;
  meetingId: string;
  resolutionId: string;
  resolution?: ResolutionDraftRow;
  intentType?: string;
  acknowledgeRisk?: boolean;
  riskFingerprint?: string;
  runTask?: typeof realRunTask;
  routeAvailability?: () => Promise<RouteAvailability>;
  checkPlan?: (edict: string, plan: unknown, world: Record<string, unknown>) => Promise<any>;
}

export interface MeetingResolutionDecreeResult extends GovernanceWorkflowRow {
  deduplicated: boolean;
}

export async function findDuplicateRisks(
  db: { select: Tx["select"] } | Tx,
  input: {
    saveId: string;
    userId: string;
    meetingId: string;
    resolutionDraftId: string;
    sourceMessageIds: string[];
  },
): Promise<DuplicateRiskItem[]> {
  const allWorkflows = await db
    .select()
    .from(governanceWorkflow)
    .where(
      and(
        eq(governanceWorkflow.saveId, input.saveId),
        eq(governanceWorkflow.userId, input.userId),
      ),
    );

  const relatedResolutionDraftIds = allWorkflows
    .map((w) => w.resolutionDraftId)
    .filter((id): id is string => typeof id === "string" && id !== input.resolutionDraftId);

  const otherResolutionsMap = new Map<string, string[]>();
  if (relatedResolutionDraftIds.length > 0) {
    const otherResolutions = await db
      .select({ id: resolutionDraft.id, sourceMessageIds: resolutionDraft.sourceMessageIds })
      .from(resolutionDraft)
      .where(
        and(
          eq(resolutionDraft.saveId, input.saveId),
          eq(resolutionDraft.userId, input.userId),
          inArray(resolutionDraft.id, relatedResolutionDraftIds),
        ),
      );
    for (const r of otherResolutions) {
      const msgIds = Array.isArray(r.sourceMessageIds) ? (r.sourceMessageIds as string[]) : [];
      otherResolutionsMap.set(r.id, msgIds);
    }
  }

  // 收集所有候选 message ID，以判定哪些是皇上发言 (role = 'player')
  const candidateMsgIds = new Set<string>(input.sourceMessageIds);
  for (const wf of allWorkflows) {
    if (wf.sourceMessageId) candidateMsgIds.add(wf.sourceMessageId);
    if (isPlainObject(wf.actionPayload)) {
      const payloadMsgIds = (wf.actionPayload as Record<string, unknown>).source_message_ids;
      if (Array.isArray(payloadMsgIds)) {
        for (const id of payloadMsgIds) {
          if (typeof id === "string") candidateMsgIds.add(id);
        }
      }
    }
  }
  for (const ids of otherResolutionsMap.values()) {
    for (const id of ids) candidateMsgIds.add(id);
  }

  const playerMsgIdSet = new Set<string>();
  const validUuidMsgIds = Array.from(candidateMsgIds).filter((id) => isUuid(id));
  if (validUuidMsgIds.length > 0) {
    const playerRows = await db
      .select({ id: message.id })
      .from(message)
      .where(
        and(
          eq(message.saveId, input.saveId),
          eq(message.userId, input.userId),
          inArray(message.id, validUuidMsgIds),
          eq(message.role, "player"),
        ),
      );
    for (const row of playerRows) {
      playerMsgIdSet.add(row.id);
    }
  }

  // 交集判定先排除 role='player' 消息，排除后为空时才用皇上发言做交集
  const getEffectiveMessageIds = (ids: string[]): string[] => {
    const nonPlayer = ids.filter((id) => !playerMsgIdSet.has(id));
    return nonPlayer.length > 0 ? nonPlayer : ids;
  };

  const effectiveTargetList = getEffectiveMessageIds(input.sourceMessageIds);
  const targetMessageSet = new Set(effectiveTargetList);

  const matched = new Map<string, DuplicateRiskItem>();

  for (const wf of allWorkflows) {
    // 若是当前决议已有的存活工作流（非撤回、非作废），由去重逻辑处理，不重复算作风险
    if (
      wf.resolutionDraftId === input.resolutionDraftId &&
      wf.status !== "withdrawn" &&
      wf.status !== "voided"
    ) {
      continue;
    }

    // 类别 1：同一会议下任何非 withdrawn 的会议来源工作流
    const isCategory1 =
      wf.conversationId === input.meetingId &&
      (wf.sourceMode === "meeting_resolution" || wf.sourceType === "meeting") &&
      wf.status !== "withdrawn";

    // 类别 2：来源消息与本决议 sourceMessageIds 有交集的工作流（voided 也算，withdrawn 排除）
    let isCategory2 = false;
    if (targetMessageSet.size > 0 && wf.status !== "withdrawn") {
      if (wf.sourceMessageId) {
        const effectiveSourceMsgIds = getEffectiveMessageIds([wf.sourceMessageId]);
        if (effectiveSourceMsgIds.some((id) => targetMessageSet.has(id))) {
          isCategory2 = true;
        }
      }
      if (!isCategory2 && wf.resolutionDraftId) {
        if (wf.resolutionDraftId === input.resolutionDraftId) {
          isCategory2 = true;
        } else {
          const otherMsgIds = otherResolutionsMap.get(wf.resolutionDraftId);
          if (otherMsgIds) {
            const effectiveOtherMsgIds = getEffectiveMessageIds(otherMsgIds);
            if (effectiveOtherMsgIds.some((id) => targetMessageSet.has(id))) {
              isCategory2 = true;
            }
          }
        }
      }
      if (!isCategory2 && isPlainObject(wf.actionPayload)) {
        const payloadMsgIds = (wf.actionPayload as Record<string, unknown>).source_message_ids;
        if (Array.isArray(payloadMsgIds)) {
          const stringPayloadIds = payloadMsgIds.filter((id): id is string => typeof id === "string");
          const effectivePayloadMsgIds = getEffectiveMessageIds(stringPayloadIds);
          if (effectivePayloadMsgIds.some((id) => targetMessageSet.has(id))) {
            isCategory2 = true;
          }
        }
      }
    }

    if (isCategory1 || isCategory2) {
      matched.set(wf.id, {
        id: wf.id,
        title: wf.title,
        status: wf.status,
        createdAt: wf.createdAt instanceof Date ? wf.createdAt.toISOString() : String(wf.createdAt),
      });
    }
  }

  return Array.from(matched.values());
}

function mapTitleFromModel(raw: unknown, fallback: string): string {
  try {
    return validateTitle(raw);
  } catch {
    return validateTitle(fallback);
  }
}


export async function createMeetingResolutionDecreeDraft(
  db: { select: Tx["select"]; insert: Tx["insert"] } | Tx,
  input: CreateMeetingResolutionDecreeInput,
): Promise<MeetingResolutionDecreeResult> {
  // 0. UUID 格式硬守卫
  if (!isUuid(input.saveId) || !isUuid(input.userId)) {
    throw new WorkflowNotFoundError();
  }
  if (!isUuid(input.meetingId)) {
    throw new WorkflowValidationError("meetingId 必须为合法 UUID");
  }
  if (!isUuid(input.resolutionId)) {
    throw new WorkflowValidationError("resolutionId 必须为合法 UUID");
  }

  // 1. 限域读取 resolution_draft（按 user_id, save_id, meeting_id）
  let resolution = input.resolution;
  if (!resolution) {
    const [row] = await db
      .select()
      .from(resolutionDraft)
      .where(
        and(
          eq(resolutionDraft.id, input.resolutionId),
          eq(resolutionDraft.userId, input.userId),
          eq(resolutionDraft.saveId, input.saveId),
          eq(resolutionDraft.meetingId, input.meetingId),
        ),
      );
    if (!row) {
      throw new WorkflowNotFoundError("决议草稿不存在");
    }
    resolution = row;
  }

  const requestedIntent = typeof input.intentType === "string" ? input.intentType.trim() : "";
  const finalIntentType = requestedIntent || "oral_edict";

  // 2. 调模型前预查：本决议已有存活工作流时直接返回（同一决议重复点击只产生一条）
  const [existing] = await db
    .select()
    .from(governanceWorkflow)
    .where(
      and(
        eq(governanceWorkflow.saveId, input.saveId),
        eq(governanceWorkflow.userId, input.userId),
        eq(governanceWorkflow.resolutionDraftId, input.resolutionId),
        eq(governanceWorkflow.sourceMode, "meeting_resolution"),
        eq(governanceWorkflow.intentType, finalIntentType),
        notInArray(governanceWorkflow.status, ["withdrawn", "voided"]),
      ),
    );
  if (existing) {
    return { ...existing, deduplicated: true };
  }

  // 3. 「可能重复」风险检查
  const sourceMessageIds = Array.isArray(resolution.sourceMessageIds)
    ? (resolution.sourceMessageIds as string[])
    : [];

  const duplicateRisks = await findDuplicateRisks(db, {
    saveId: input.saveId,
    userId: input.userId,
    meetingId: input.meetingId,
    resolutionDraftId: input.resolutionId,
    sourceMessageIds,
  });

  let riskFingerprint: string | null = null;
  if (duplicateRisks.length > 0) {
    riskFingerprint = computeRiskFingerprint(duplicateRisks);
    if (!input.acknowledgeRisk) {
      throw new DuplicateRiskError(duplicateRisks, riskFingerprint);
    }
    if (input.riskFingerprint !== riskFingerprint) {
      throw new DuplicateRiskError(duplicateRisks, riskFingerprint);
    }
  }

  // 4. 路由可用性
  const checkRoute = input.routeAvailability ?? (() => routeAvailability("story_interpret"));
  const availability = await checkRoute();
  if (availability === "not_configured") {
    throw new ModelNotConfiguredError();
  }
  if (availability === "config_error") {
    throw new ModelInterpretError(
      "模型配置暂不可用，请前往「设置 → 模型」检查配置或稍后重试。",
      "config_unavailable",
    );
  }

  // 5. 模型调用（runTask 在行锁之外执行）
  const speechText = `${resolution.title}\n${resolution.body}`.trim();
  const prompt = buildStoryInterpretPrompt({
    speechText,
    context: await loadStoryInterpretContext(db, input.saveId, input.userId),
  });
  const runner = input.runTask ?? realRunTask;
  let taskRes: TaskOutput;
  try {
    taskRes = await runner({
      taskKey: "story_interpret",
      system: prompt.system,
      user: prompt.user,
      json: true,
      saveId: input.saveId,
      userId: input.userId,
    });
  } catch {
    throw new ModelInterpretError();
  }
  if (!taskRes || !taskRes.text || !taskRes.text.trim()) {
    throw new ModelInterpretError();
  }

  // 6. 解析 JSON
  let parsed: unknown;
  try {
    let raw = taskRes.text.trim();
    if (raw.startsWith("```")) {
      raw = raw.replace(/^```[a-z]*\n?/i, "").replace(/\n?```$/i, "").trim();
    }
    parsed = JSON.parse(raw);
  } catch {
    throw new ModelInterpretOutputError("钦天监未能解析决议，模型返回非合法 JSON，未创建草稿，请重试。");
  }
  if (!isPlainObject(parsed)) {
    throw new ModelInterpretOutputError("钦天监未能解析决议，模型返回结构不合法，未创建草稿，请重试。");
  }

  const payloadCandidate = isPlainObject(parsed.actionPayload) ? parsed.actionPayload : null;
  const oracleFromField = typeof parsed.oracleText === "string" ? parsed.oracleText.trim() : "";
  const oracleFromSummary =
    payloadCandidate && typeof payloadCandidate.summary === "string"
      ? payloadCandidate.summary.trim()
      : "";
  const oracleTextRaw = oracleFromField || oracleFromSummary || resolution.body;
  let oracleText: string;
  try {
    oracleText = validateOracleText(oracleTextRaw);
  } catch (err) {
    if (err instanceof WorkflowValidationError) {
      throw new ModelInterpretOutputError(
        `钦天监未能解析决议，模型返回的口谕正文不合法（${err.message}），未创建草稿，请重试。`,
      );
    }
    throw err;
  }

  const title = mapTitleFromModel(parsed.title, resolution.title);
  if (!payloadCandidate) {
    throw new ModelInterpretOutputError(
      "钦天监未能解析决议，模型返回拟办载荷不是纯对象，未创建草稿，请重试。",
    );
  }
  const actionPayload = await mapPayloadFromModel(payloadCandidate, {
    saveId: input.saveId,
    oracleText,
    db,
    checkPlanFn: input.checkPlan,
  });

  const detectedIntentType =
    typeof parsed.detectedIntentType === "string" && parsed.detectedIntentType.trim()
      ? parsed.detectedIntentType.trim()
      : "oral_edict";

  const payloadWithMeta: Record<string, unknown> = {
    ...actionPayload,
    detected_intent_type: detectedIntentType,
    resolution_draft_id: resolution.id,
    source_message_ids: sourceMessageIds,
  };

  if (input.acknowledgeRisk && duplicateRisks.length > 0 && riskFingerprint) {
    payloadWithMeta.duplicate_risk_acknowledged = true;
    payloadWithMeta.risk_fingerprint = riskFingerprint;
    payloadWithMeta.acknowledged_risks = duplicateRisks;
  }

  try {
    validateActionPayload(payloadWithMeta);
  } catch (err) {
    if (err instanceof WorkflowValidationError) {
      throw new ModelInterpretOutputError(
        `钦天监未能解析决议，模型返回拟办载荷超出上限，未创建草稿，请重试。`,
      );
    }
    throw err;
  }

  // 7. 插入草稿，冲突交给唯一索引处理并返回已有记录
  const inserted = await db
    .insert(governanceWorkflow)
    .values({
      saveId: input.saveId,
      userId: input.userId,
      sourceType: "meeting",
      sourceMessageId: null,
      conversationId: input.meetingId,
      summonNo: null,
      contextFingerprint: null,
      sourceMode: "meeting_resolution",
      resolutionDraftId: resolution.id,
      intentType: finalIntentType,
      title,
      oracleText,
      actionPayload: payloadWithMeta,
      status: "draft",
      revision: 1,
    })
    .onConflictDoNothing()
    .returning();

  if (inserted.length > 0) {
    return { ...inserted[0]!, deduplicated: false };
  }

  // 并发已建：按 (saveId, resolutionDraftId, intentType) 且 sourceMode='meeting_resolution' 查回（不报 23505）
  const [concurrent] = await db
    .select()
    .from(governanceWorkflow)
    .where(
      and(
        eq(governanceWorkflow.saveId, input.saveId),
        eq(governanceWorkflow.userId, input.userId),
        eq(governanceWorkflow.resolutionDraftId, resolution.id),
        eq(governanceWorkflow.sourceMode, "meeting_resolution"),
        eq(governanceWorkflow.intentType, finalIntentType),
        notInArray(governanceWorkflow.status, ["withdrawn", "voided"]),
      ),
    );
  if (!concurrent) {
    throw new Error("并发写入后未查到已有会议成旨草稿");
  }
  return { ...concurrent, deduplicated: true };
}
