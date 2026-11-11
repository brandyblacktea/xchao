/**
 * 治理工作流草稿与流转逻辑（T07 切片一 · 契约 §2）。
 *
 * 核心契约：
 * 1. 本切片只管起草与元数据流转，绝对不写世界、不动 save.version、不写 save_file、不持 save 行锁。
 * 2. 传口谕同步调用 runTask("story_interpret")，并在调用模型前预查去重（防连点重复调用模型）。
 * 3. 剥离动作与心声，只有台词进入 oracle_text。
 * 4. 修改草稿、御览、驳回、撤回均走 revision CAS；跨用户/跨存档返回 404。
 * 5. 输入与模型回包严格校验上限：title≤80字，oracleText≤1000字，actionPayload为纯对象且序列化≤8KB。
 * 6. 区分未配置模型与调用/输出失败：未配置指向设置页，调用/输出失败提示重试。
 */

import { and, eq, isNull, ne, sql } from "drizzle-orm";

import { routeAvailability, runTask as realRunTask, type RouteAvailability, type TaskOutput } from "@/ai/runTask";
import { appUser, conversation, governanceWorkflow, message, type GovernanceWorkflowRow } from "@/db/schema";
import { loadFiles, type Tx } from "@/engine-client/dir";
import { payloadFingerprint } from "@/lib/api";
import { speechOnly } from "@/lib/chat/stage-directions";
import {
  PayloadConfirmationError,
  verifyPayloadConfirmation,
} from "@/lib/workflow/confirmation";
import { buildExecutablePayload } from "@/lib/workflow/payload";
import { assertLegacyWorkflowRoute } from "@/lib/workflow/legacy-route-guard";
import { buildStoryInterpretPrompt } from "@/prompts/story-interpret";
import { loadStoryInterpretContext } from "./story-interpret-context";
import { mapPayloadFromModel, ModelInterpretOutputError } from "@/lib/workflow/model-payload";
export { ModelInterpretOutputError };

export { WorkflowError } from "@/lib/workflow/errors";
import { WorkflowError } from "@/lib/workflow/errors";

export const WORKFLOW_LIMITS = {
  TITLE_MAX: 80,
  ORACLE_TEXT_MAX: 1000,
  ACTION_PAYLOAD_MAX_BYTES: 8192, // 8 KB
} as const;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(val: unknown): val is string {
  return typeof val === "string" && UUID_REGEX.test(val);
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 把数据库/驱动返回的 jsonb 值收敛成纯对象（多数驱动已解析为对象，个别场景回字符串）。 */
function normalizeJsonPayload(v: unknown): Record<string, unknown> | null {
  if (isPlainObject(v)) return v;
  if (typeof v === "string") {
    try {
      const parsed: unknown = JSON.parse(v);
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function validateTitle(title: unknown): string {
  if (typeof title !== "string" || !title.trim()) {
    throw new WorkflowValidationError("标题不能为空");
  }
  const trimmed = title.trim();
  if (trimmed.length > WORKFLOW_LIMITS.TITLE_MAX) {
    throw new WorkflowValidationError(`标题长度不能超过 ${WORKFLOW_LIMITS.TITLE_MAX} 字`);
  }
  return trimmed;
}

export function validateOracleText(text: unknown, fieldName = "口谕文本"): string {
  if (typeof text !== "string" || !text.trim()) {
    throw new WorkflowValidationError(`${fieldName}不能为空`);
  }
  const trimmed = text.trim();
  if (trimmed.length > WORKFLOW_LIMITS.ORACLE_TEXT_MAX) {
    throw new WorkflowValidationError(`${fieldName}长度不能超过 ${WORKFLOW_LIMITS.ORACLE_TEXT_MAX} 字`);
  }
  return trimmed;
}

export function validateActionPayload(payload: unknown): Record<string, unknown> {
  if (!isPlainObject(payload)) {
    throw new WorkflowValidationError("actionPayload 必须为纯对象（非 null、非数组）");
  }
  let str: string;
  try {
    str = JSON.stringify(payload);
  } catch {
    throw new WorkflowValidationError("actionPayload 无法序列化");
  }
  if (str.length > WORKFLOW_LIMITS.ACTION_PAYLOAD_MAX_BYTES) {
    throw new WorkflowValidationError(`actionPayload 序列化后不能超过 ${WORKFLOW_LIMITS.ACTION_PAYLOAD_MAX_BYTES} 字节`);
  }
  return payload;
}

export class WorkflowNotFoundError extends WorkflowError {
  constructor(message = "工作流不存在") {
    super(message, 1, 404);
    this.name = "WorkflowNotFoundError";
  }
}

export class RevisionConflictError extends WorkflowError {
  constructor(message = "草稿版本冲突，请刷新后重试") {
    super(message, 409, 409);
    this.name = "RevisionConflictError";
  }
}

export class InvalidStateError extends WorkflowError {
  constructor(message = "当前工作流状态不允许该操作") {
    super(message, 409, 409);
    this.name = "InvalidStateError";
  }
}

export class WorkflowValidationError extends WorkflowError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 2, 400, details);
    this.name = "WorkflowValidationError";
  }
}

/** 未配置「传口谕」模型（指向「设置 → 模型」的明确提示）。 */
export class ModelNotConfiguredError extends WorkflowError {
  readonly reason = "not_configured";
  constructor(
    message = "未配置「传口谕」模型，未创建草稿。请前往「设置 → 模型」为 story_interpret 配置主模型或备用模型后再试。",
  ) {
    super(message, 4, 503, { reason: "not_configured" });
    this.name = "ModelNotConfiguredError";
  }
}

/** 模型调用失败或不可用（重试提示）。 */
export class ModelInterpretError extends WorkflowError {
  readonly reason: "model_failed" | "config_unavailable";
  constructor(
    message = "钦天监未能解析口谕，未创建草稿，请重试。",
    reason: "model_failed" | "config_unavailable" = "model_failed",
  ) {
    super(message, 4, 503, { reason });
    this.reason = reason;
    this.name = "ModelInterpretError";
  }
}


export interface CreateOralDecreeInput {
  saveId: string;
  userId: string;
  conversationId: string;
  characterId: string;
  sourceMessageId: string;
  intentType?: string;
  oracleTextOverride?: string;
  runTask?: typeof realRunTask;
  routeAvailability?: () => Promise<RouteAvailability>;
  checkPlan?: (edict: string, plan: unknown, world: Record<string, unknown>) => Promise<any>;
}

export interface OralDecreeResult extends GovernanceWorkflowRow {
  deduplicated: boolean;
}

/**
 * 传口谕生成治理草稿（契约 §2.2）。
 * 不持 save 行锁、不开长事务。
 */
export async function createOralDecreeDraft(
  db: { select: Tx["select"]; insert: Tx["insert"] } | Tx,
  input: CreateOralDecreeInput,
): Promise<OralDecreeResult> {
  // 0. UUID 与字段格式硬守卫
  if (!isUuid(input.saveId) || !isUuid(input.userId)) {
    throw new WorkflowNotFoundError();
  }
  if (!isUuid(input.conversationId)) {
    throw new WorkflowValidationError("conversationId 必须为合法 UUID");
  }
  if (!isUuid(input.sourceMessageId)) {
    throw new WorkflowValidationError("sourceMessageId 必须为合法 UUID");
  }
  if (typeof input.characterId !== "string" || !input.characterId.trim()) {
    throw new WorkflowValidationError("characterId 不能为空");
  }
  if (input.oracleTextOverride !== undefined) {
    validateOracleText(input.oracleTextOverride, "oracleTextOverride");
  }

  // 1. 校验消息存在性与状态
  const [msg] = await db
    .select()
    .from(message)
    .where(
      and(
        eq(message.id, input.sourceMessageId),
        eq(message.saveId, input.saveId),
        eq(message.userId, input.userId),
        eq(message.conversationId, input.conversationId),
      ),
    );
  if (!msg || msg.status !== "done") {
    throw new WorkflowValidationError("消息不存在或尚未完成生成");
  }

  // 2. 校验会话：单聊（kind='direct'）、active/paused、召见段一致、角色一致
  const [conv] = await db
    .select()
    .from(conversation)
    .where(
      and(
        eq(conversation.id, input.conversationId),
        eq(conversation.saveId, input.saveId),
        eq(conversation.userId, input.userId),
      ),
    );
  if (
    !conv ||
    conv.kind !== "direct" ||
    (conv.status !== "active" && conv.status !== "paused") ||
    msg.summonNo !== conv.summonNo ||
    conv.characterId !== input.characterId
  ) {
    throw new WorkflowValidationError("消息/会话/召见段不合法");
  }
  if (msg.role === "character" && msg.characterId !== conv.characterId) {
    throw new WorkflowValidationError("角色消息的角色不匹配");
  }

  // 3. 剥离动作与心声，只留纯台词
  const cleanSpeech = speechOnly(msg.body);
  if (!cleanSpeech || !cleanSpeech.trim()) {
    throw new WorkflowValidationError("台词内容为空，无法提取口谕");
  }
  if (cleanSpeech.length > WORKFLOW_LIMITS.ORACLE_TEXT_MAX) {
    throw new WorkflowValidationError(`台词长度不能超过 ${WORKFLOW_LIMITS.ORACLE_TEXT_MAX} 字`);
  }
  const oracleText = input.oracleTextOverride?.trim() || cleanSpeech;

  // 4. 调用模型前预查（必须在调模型之前；命中即返回，不调模型，防连点浪费与重复生成）
  if (input.intentType && input.intentType.trim()) {
    const trimmedIntent = input.intentType.trim();
    const [existing] = await db
      .select()
      .from(governanceWorkflow)
      .where(
        and(
          eq(governanceWorkflow.saveId, input.saveId),
          eq(governanceWorkflow.userId, input.userId),
          eq(governanceWorkflow.sourceMessageId, input.sourceMessageId),
          eq(governanceWorkflow.intentType, trimmedIntent),
          ne(governanceWorkflow.status, "withdrawn"),
        ),
      );
    if (existing) {
      return { ...existing, deduplicated: true };
    }
  } else {
    // 请求未带 intentType：按 (save_id, source_message_id, status <> 'withdrawn') 查
    const [existing] = await db
      .select()
      .from(governanceWorkflow)
      .where(
        and(
          eq(governanceWorkflow.saveId, input.saveId),
          eq(governanceWorkflow.userId, input.userId),
          eq(governanceWorkflow.sourceMessageId, input.sourceMessageId),
          ne(governanceWorkflow.status, "withdrawn"),
        ),
      );
    if (existing) {
      return { ...existing, deduplicated: true };
    }
  }

  // 5. 校验模型路由可用性（R4：区分未配置与调用失败）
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

  // 6. 同步调用一次 story_interpret
  const prompt = buildStoryInterpretPrompt({
    speechText: cleanSpeech,
    oracleTextOverride: input.oracleTextOverride,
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

  // 7. 解析模型 JSON 并严格校验字段结构与体积（R1, R3）
  let parsed: unknown;
  try {
    let raw = taskRes.text.trim();
    if (raw.startsWith("```")) {
      raw = raw.replace(/^```[a-z]*\n?/i, "").replace(/\n?```$/i, "").trim();
    }
    parsed = JSON.parse(raw);
  } catch {
    throw new ModelInterpretOutputError("钦天监未能解析口谕，模型返回非合法 JSON，未创建草稿，请重试。");
  }

  if (!isPlainObject(parsed)) {
    throw new ModelInterpretOutputError("钦天监未能解析口谕，模型返回结构不合法，未创建草稿，请重试。");
  }

  // R1：标题必须为非空字符串且长度不超过 80 字
  if (typeof parsed.title !== "string" || !parsed.title.trim()) {
    throw new ModelInterpretOutputError("钦天监未能解析口谕，模型返回标题为空，未创建草稿，请重试。");
  }
  const trimmedTitle = parsed.title.trim();
  if (trimmedTitle.length > WORKFLOW_LIMITS.TITLE_MAX) {
    throw new ModelInterpretOutputError(`钦天监未能解析口谕，模型返回标题超过 ${WORKFLOW_LIMITS.TITLE_MAX} 字，未创建草稿，请重试。`);
  }
  const title = trimmedTitle;

  const detectedIntentType = typeof parsed.detectedIntentType === "string" && parsed.detectedIntentType.trim()
    ? parsed.detectedIntentType.trim()
    : "oral_edict";

  // R3 & R1：actionPayload 必须为纯对象（非 null、非数组）且序列化不超过 8KB
  if (!isPlainObject(parsed.actionPayload)) {
    throw new ModelInterpretOutputError("钦天监未能解析口谕，模型返回拟办载荷不是纯对象，未创建草稿，请重试。");
  }

  const mappedPayload = await mapPayloadFromModel(parsed.actionPayload, {
    saveId: input.saveId,
    oracleText,
    db,
    checkPlanFn: input.checkPlan,
  });

  const actionPayload = { ...mappedPayload, detected_intent_type: detectedIntentType };
  if (JSON.stringify(actionPayload).length > WORKFLOW_LIMITS.ACTION_PAYLOAD_MAX_BYTES) {
    throw new ModelInterpretOutputError(`钦天监未能解析口谕，模型返回拟办载荷超出 ${WORKFLOW_LIMITS.ACTION_PAYLOAD_MAX_BYTES} 字节上限，未创建草稿，请重试。`);
  }

  const finalIntentType = input.intentType?.trim() || "oral_edict";

  // 8. 写入数据库，利用唯一索引 ON CONFLICT DO NOTHING 防并发重复
  const inserted = await db
    .insert(governanceWorkflow)
    .values({
      saveId: input.saveId,
      userId: input.userId,
      sourceType: "chat",
      sourceMessageId: input.sourceMessageId,
      intentType: finalIntentType,
      title,
      oracleText,
      actionPayload,
      status: "draft",
      revision: 1,
    })
    .onConflictDoNothing()
    .returning();

  if (inserted.length > 0) {
    return { ...inserted[0]!, deduplicated: false };
  }

  // 并发已建：查已有行返回，不报 23505
  const [existing] = await db
    .select()
    .from(governanceWorkflow)
    .where(
      and(
        eq(governanceWorkflow.saveId, input.saveId),
        eq(governanceWorkflow.userId, input.userId),
        eq(governanceWorkflow.sourceMessageId, input.sourceMessageId),
        eq(governanceWorkflow.intentType, finalIntentType),
        ne(governanceWorkflow.status, "withdrawn"),
      ),
    );
  if (!existing) {
    throw new Error("并发写入后未查到已有草稿");
  }
  return { ...existing, deduplicated: true };
}

export interface UpdateWorkflowDraftInput {
  saveId: string;
  userId: string;
  workflowId: string;
  expectedRevision: number;
  title?: string;
  oracleText?: string;
  actionPayload?: Record<string, unknown>;
  /** R5：结构化执行提案（对象或 null），由服务端确定性构建 argv 后写回 actionPayload。 */
  proposal?: unknown;
  /** A16：开放旨意补充主办人（字符串），服务端将其补入当前草稿的 edict_open 提案中并重新构建。 */
  openActor?: string;
}

/**
 * R9：原文变更后清除旧的可执行字段（argv / ops / proposal），保留 summary/target/details。
 *
 * 旧 argv/ops 是「针对旧原文」构建的，原文一变就必须失效；否则玩家改了原文、
 * 批准时仍会执行旧参数。重新构建只能通过新的 proposal 走确定性构建器。
 */
function stripExecutableFields(actionPayload: unknown): Record<string, unknown> {
  const base = normalizeJsonPayload(actionPayload);
  if (!base) return {};
  const stripped: Record<string, unknown> = { ...base };
  delete stripped.argv;
  delete stripped.ops;
  delete stripped.proposal;
  // note 是旧原文附带的拟办备注；原文变了要一并清掉，执行时改用新的 oracleText 作为原旨，
  // 不能让旧备注跟着新原文进入起居注。
  delete stripped.note;
  return stripped;
}

/** UPDATE CAS：仅当行仍为 legacy protocol 时才允许旧入口写入。 */
function legacyRouteCasWhere() {
  return and(eq(governanceWorkflow.protocolVersion, 1), isNull(governanceWorkflow.routeMode));
}

/**
 * 修改草稿并首次/重新送审（契约 §2.3 + R9 原文绑定 + A16 主办人补全）。
 * 状态由 draft 或 awaiting_review 流转为 awaiting_review，revision + 1。
 *
 * R9：`oracleText`（trim 后）发生变化时——
 * - 同一 PATCH 直接携带 `actionPayload` → 400 `ORACLE_TEXT_CHANGED_REEXECUTE`；
 * - 未带新 proposal → 删除旧 argv/ops/proposal，只保留摘要字段；
 * - 带新 proposal → 以删除可执行字段后的载荷为底重新确定性构建并落库；
 * - revision 照旧 +1，旧确认 token 因 revision/载荷变化失效。
 */
export async function updateWorkflowDraft(
  tx: Tx,
  input: UpdateWorkflowDraftInput,
): Promise<GovernanceWorkflowRow> {
  if (!isUuid(input.workflowId) || !isUuid(input.saveId) || !isUuid(input.userId)) {
    throw new WorkflowNotFoundError();
  }

  const [row] = await tx
    .select()
    .from(governanceWorkflow)
    .where(
      and(
        eq(governanceWorkflow.id, input.workflowId),
        eq(governanceWorkflow.saveId, input.saveId),
        eq(governanceWorkflow.userId, input.userId),
      ),
    )
    .for("update");
  if (!row) {
    throw new WorkflowNotFoundError();
  }
  assertLegacyWorkflowRoute(row);
  if (row.status !== "draft" && row.status !== "awaiting_review") {
    throw new InvalidStateError(`当前工作流状态（${row.status}）不允许修改草稿`);
  }
  if (row.revision !== input.expectedRevision) {
    throw new RevisionConflictError();
  }

  // R5 & A16：直接传 actionPayload、传 proposal、传 openActor 三选一；多传 400。
  if (input.actionPayload !== undefined && input.proposal !== undefined) {
    throw new WorkflowValidationError("actionPayload 与 proposal 不能同时提供，请二选一");
  }
  if (input.openActor !== undefined && input.proposal !== undefined) {
    throw new WorkflowValidationError("openActor 与 proposal 不能同时提供，请二选一");
  }
  if (input.openActor !== undefined && input.actionPayload !== undefined) {
    throw new WorkflowValidationError("openActor 与 actionPayload 不能同时提供，请二选一");
  }
  if (input.proposal !== undefined && input.proposal !== null && !isPlainObject(input.proposal)) {
    throw new WorkflowValidationError("proposal 必须为纯对象或 null");
  }
  if (input.openActor !== undefined) {
    if (typeof input.openActor !== "string" || !input.openActor.trim()) {
      throw new WorkflowValidationError("openActor 不能为空");
    }
    const trimmedActor = input.openActor.trim();
    if (trimmedActor.length > 40) {
      throw new WorkflowValidationError("openActor 长度不能超过 40 字");
    }
    if (trimmedActor.startsWith("-")) {
      throw new WorkflowValidationError('openActor 不得以 "-" 开头');
    }
  }

  const patch: Record<string, any> = {
    status: "awaiting_review",
    revision: row.revision + 1,
    updatedAt: sql`now()`,
  };
  if (input.title !== undefined) patch.title = validateTitle(input.title);

  // R9：原文是否变化以 trim 后文本为准（与 validateOracleText 的归一化一致）。
  let oracleTextChanged = false;
  if (input.oracleText !== undefined) {
    const nextOracleText = validateOracleText(input.oracleText, "oracleText");
    patch.oracleText = nextOracleText;
    oracleTextChanged = nextOracleText !== row.oracleText.trim();
  }

  function buildFromOpenActor(basePayload: unknown) {
    const currentPayload = normalizeJsonPayload(row!.actionPayload);
    const currentProposal = isPlainObject(currentPayload?.proposal) ? currentPayload.proposal : null;
    const currentPlan = isPlainObject(currentProposal?.plan) ? currentProposal.plan : null;
    if (!currentProposal || currentProposal.kind !== "edict_open" || !currentPlan) {
      throw new WorkflowValidationError("当前草稿没有开放旨意方案（edict_open），无法设置主办人");
    }
    const { needsActor: _needsActor, ...restProposal } = currentProposal;
    const effectiveProposal = {
      ...restProposal,
      plan: {
        ...currentPlan,
        actor: input.openActor!.trim(),
      },
    };
    const built = buildExecutablePayload(basePayload, effectiveProposal);
    if (!built.ok) {
      throw new WorkflowValidationError(built.message, {
        errorCode: built.errorCode,
        missing: built.missing,
      });
    }
    return validateActionPayload(built.actionPayload);
  }

  if (oracleTextChanged) {
    // R9：原文变了，旧 argv/ops 是针对旧原文构建的，绝不允许同一 PATCH 直接带 actionPayload 绕过。
    if (input.actionPayload !== undefined) {
      throw new WorkflowValidationError(
        "原文已变更，不能直接提交 actionPayload；请重新预览并确认拟执行内容",
        { errorCode: "ORACLE_TEXT_CHANGED_REEXECUTE" },
      );
    }

    const strippedBase = stripExecutableFields(row.actionPayload);
    if (input.openActor !== undefined) {
      patch.actionPayload = buildFromOpenActor(strippedBase);
    } else if (input.proposal !== undefined && input.proposal !== null) {
      // 给定了新提案：以「删掉旧可执行字段」的载荷为底重新确定性构建并落库。
      const built = buildExecutablePayload(strippedBase, input.proposal);
      if (!built.ok) {
        throw new WorkflowValidationError(built.message, {
          errorCode: built.errorCode,
          missing: built.missing,
        });
      }
      patch.actionPayload = validateActionPayload(built.actionPayload);
    } else {
      // 没给新提案（含显式 null=清空）：旧 argv/ops/proposal 立即失效，只留摘要。
      patch.actionPayload = validateActionPayload(strippedBase);
    }
  } else {
    if (input.actionPayload !== undefined) patch.actionPayload = validateActionPayload(input.actionPayload);
    if (input.openActor !== undefined) {
      patch.actionPayload = buildFromOpenActor(row.actionPayload);
    } else if (input.proposal !== undefined) {
      // R5：以当前行 actionPayload 为底、proposal 为覆盖，服务端确定性构建可执行载荷。
      // 构建失败时在此抛出，事务回滚，原行与 revision 均不变。
      const built = buildExecutablePayload(row.actionPayload, input.proposal);
      if (!built.ok) {
        throw new WorkflowValidationError(built.message, {
          errorCode: built.errorCode,
          missing: built.missing,
        });
      }
      patch.actionPayload = validateActionPayload(built.actionPayload);
    }
  }

  const [updated] = await tx
    .update(governanceWorkflow)
    .set(patch)
    .where(
      and(
        eq(governanceWorkflow.id, input.workflowId),
        eq(governanceWorkflow.saveId, input.saveId),
        eq(governanceWorkflow.userId, input.userId),
        eq(governanceWorkflow.revision, input.expectedRevision),
        sql`${governanceWorkflow.status} in ('draft', 'awaiting_review')`,
        legacyRouteCasWhere(),
      ),
    )
    .returning();

  if (!updated) {
    const [current] = await tx
      .select({ status: governanceWorkflow.status, revision: governanceWorkflow.revision })
      .from(governanceWorkflow)
      .where(
        and(
          eq(governanceWorkflow.id, input.workflowId),
          eq(governanceWorkflow.saveId, input.saveId),
          eq(governanceWorkflow.userId, input.userId),
        ),
      );
    if (!current) throw new WorkflowNotFoundError();
    if (current.status !== "draft" && current.status !== "awaiting_review") {
      throw new InvalidStateError(`当前工作流状态（${current.status}）不允许修改草稿`);
    }
    throw new RevisionConflictError();
  }
  return updated;
}

export interface ReviewWorkflowDraftInput {
  saveId: string;
  userId: string;
  workflowId: string;
  expectedRevision: number;
  action: "approve" | "reject";
  approvedBy?: string;
  /**
   * R10：批准必须携带的确认令牌（由 `POST .../payload/confirm` 签发）。
   * 驳回不需要。缺失/签名不符/过期/claim 不符一律 400 且状态与快照不变。
   */
  confirmationToken?: string;
}

/**
 * 御览或驳回草稿（契约 §2.4 与 T07 第二切片批准扩展）。
 * 仅允许在 awaiting_review 状态下执行，流转至 approved 或 rejected，revision + 1。
 * 批准时写入 approved_payload_fp、approved_org_revision、approved_by 三项快照。
 *
 * R10：批准前先构建可执行载荷，再校验确认令牌；令牌绑定「当前行 revision +
 * oracleText + 构建后的 actionPayload」，因此改原文/提案/载荷或 revision+1 都会失效。
 */
export async function reviewWorkflowDraft(
  tx: Tx,
  input: ReviewWorkflowDraftInput,
): Promise<GovernanceWorkflowRow> {
  if (!isUuid(input.workflowId) || !isUuid(input.saveId) || !isUuid(input.userId)) {
    throw new WorkflowNotFoundError();
  }

  const [row] = await tx
    .select()
    .from(governanceWorkflow)
    .where(
      and(
        eq(governanceWorkflow.id, input.workflowId),
        eq(governanceWorkflow.saveId, input.saveId),
        eq(governanceWorkflow.userId, input.userId),
      ),
    );
  if (!row) {
    throw new WorkflowNotFoundError();
  }
  assertLegacyWorkflowRoute(row);
  if (row.status !== "awaiting_review") {
    throw new InvalidStateError(`当前工作流状态（${row.status}）不允许御览或驳回`);
  }
  if (row.revision !== input.expectedRevision) {
    throw new RevisionConflictError();
  }

  let approvedPayloadFp: string | null = null;
  let approvedOrgRevision: number | null = null;
  let approvedBy: string | null = null;
  let approvedActionPayload: Record<string, unknown> | null = null;

  if (input.action === "approve") {
    // R5 批准门禁：必须先在服务端构建/校验出可执行载荷，否则 400 且不写快照、不改状态。
    // 不在这里补参、不猜金额/人名；执行器只读已批准的 argv/ops。
    // 世界一律取自服务端在存档锁内读到的存档文件。
    const files = await loadFiles(tx, input.saveId, ["world.json"]);
    let world: any = null;
    if (files["world.json"]) {
      try {
        world = JSON.parse(files["world.json"].toString("utf8"));
      } catch {
        world = null;
      }
    }
    const built = buildExecutablePayload(row.actionPayload, undefined, { world });
    if (!built.ok) {
      throw new WorkflowValidationError(built.message, {
        errorCode: built.errorCode,
        missing: built.missing,
      });
    }

    // R10 确认门禁：载荷能构建还不够，必须证明玩家已确认「这一版原文 + 这一份载荷」。
    // 校验失败在 UPDATE 之前抛出 → 状态、revision、三项批准快照全部不变（零改动）。
    try {
      verifyPayloadConfirmation(
        {
          userId: input.userId,
          saveId: input.saveId,
          workflowId: input.workflowId,
          revision: row.revision,
          oracleText: row.oracleText,
          actionPayload: built.actionPayload,
        },
        input.confirmationToken,
      );
    } catch (err) {
      if (err instanceof PayloadConfirmationError) {
        throw new WorkflowValidationError(err.message, { errorCode: err.errorCode });
      }
      throw err;
    }

    // R5 复审接缝：合法的 proposal 摘要草稿此前只「校验通过」却没有把 argv 落库，
    // 批准后的 approved actionPayload 仍无 argv，执行必 400。这里把构建结果写回 actionPayload。
    // jsonb 会重排对象键序：先让 Postgres 在同事务里把即将写入的载荷规范化（只读 SELECT），
    // 再用规范化后的载荷取指纹——否则内存键序与执行时从库里回读的键序不同，
    // executor 复算 approved_payload_fp 会误判不符。写库仍只在下方的同一次 UPDATE 完成。
    const [normalizedRow] = await tx
      .select({ payload: sql<unknown>`${JSON.stringify(built.actionPayload)}::jsonb` })
      .from(governanceWorkflow)
      .where(eq(governanceWorkflow.id, input.workflowId))
      .limit(1);
    approvedActionPayload = normalizeJsonPayload(normalizedRow?.payload) ?? built.actionPayload;
    approvedPayloadFp = payloadFingerprint({
      oracleText: row.oracleText,
      actionPayload: approvedActionPayload,
    });
    const loaded = await loadFiles(tx, input.saveId, ["world.json"]);
    let currentOrgRev = 0;
    if (loaded["world.json"]) {
      try {
        const world = JSON.parse(loaded["world.json"].toString("utf8")) as Record<string, any>;
        currentOrgRev = world.org_ext?.revision ?? 0;
      } catch {
        currentOrgRev = 0;
      }
    }
    approvedOrgRevision = currentOrgRev;
    approvedBy = input.approvedBy ?? "emperor";
  }

  const targetStatus = input.action === "approve" ? "approved" : "rejected";
  const [updated] = await tx
    .update(governanceWorkflow)
    .set({
      status: targetStatus,
      revision: row.revision + 1,
      approvedPayloadFp,
      approvedOrgRevision,
      approvedBy,
      // 批准时同一次 UPDATE 写入构建后的可执行载荷（含 argv、已删旧 ops）；驳回不动载荷。
      ...(approvedActionPayload ? { actionPayload: approvedActionPayload } : {}),
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(governanceWorkflow.id, input.workflowId),
        eq(governanceWorkflow.saveId, input.saveId),
        eq(governanceWorkflow.userId, input.userId),
        eq(governanceWorkflow.revision, input.expectedRevision),
        eq(governanceWorkflow.status, "awaiting_review"),
        legacyRouteCasWhere(),
      ),
    )
    .returning();

  if (!updated) {
    const [current] = await tx
      .select({ status: governanceWorkflow.status, revision: governanceWorkflow.revision })
      .from(governanceWorkflow)
      .where(
        and(
          eq(governanceWorkflow.id, input.workflowId),
          eq(governanceWorkflow.saveId, input.saveId),
          eq(governanceWorkflow.userId, input.userId),
        ),
      );
    if (!current) throw new WorkflowNotFoundError();
    if (current.status !== "awaiting_review") {
      throw new InvalidStateError(`当前工作流状态（${current.status}）不允许御览或驳回`);
    }
    throw new RevisionConflictError();
  }
  return updated;
}

export interface WithdrawWorkflowDraftInput {
  saveId: string;
  userId: string;
  workflowId: string;
  expectedRevision: number;
}

/**
 * 撤回草稿（契约 §2.4）。
 * 允许在 draft 或 awaiting_review 状态下撤回，流转至 withdrawn，revision + 1。
 */
export async function withdrawWorkflowDraft(
  tx: Tx,
  input: WithdrawWorkflowDraftInput,
): Promise<GovernanceWorkflowRow> {
  if (!isUuid(input.workflowId) || !isUuid(input.saveId) || !isUuid(input.userId)) {
    throw new WorkflowNotFoundError();
  }

  const [row] = await tx
    .select()
    .from(governanceWorkflow)
    .where(
      and(
        eq(governanceWorkflow.id, input.workflowId),
        eq(governanceWorkflow.saveId, input.saveId),
        eq(governanceWorkflow.userId, input.userId),
      ),
    );
  if (!row) {
    throw new WorkflowNotFoundError();
  }
  assertLegacyWorkflowRoute(row);
  if (row.status !== "draft" && row.status !== "awaiting_review") {
    throw new InvalidStateError(`当前工作流状态（${row.status}）不允许撤回`);
  }
  if (row.revision !== input.expectedRevision) {
    throw new RevisionConflictError();
  }

  const [updated] = await tx
    .update(governanceWorkflow)
    .set({
      status: "withdrawn",
      revision: row.revision + 1,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(governanceWorkflow.id, input.workflowId),
        eq(governanceWorkflow.saveId, input.saveId),
        eq(governanceWorkflow.userId, input.userId),
        eq(governanceWorkflow.revision, input.expectedRevision),
        sql`${governanceWorkflow.status} in ('draft', 'awaiting_review')`,
        legacyRouteCasWhere(),
      ),
    )
    .returning();

  if (!updated) {
    const [current] = await tx
      .select({ status: governanceWorkflow.status, revision: governanceWorkflow.revision })
      .from(governanceWorkflow)
      .where(
        and(
          eq(governanceWorkflow.id, input.workflowId),
          eq(governanceWorkflow.saveId, input.saveId),
          eq(governanceWorkflow.userId, input.userId),
        ),
      );
    if (!current) throw new WorkflowNotFoundError();
    if (current.status !== "draft" && current.status !== "awaiting_review") {
      throw new InvalidStateError(`当前工作流状态（${current.status}）不允许撤回`);
    }
    throw new RevisionConflictError();
  }
  return updated;
}

/**
 * 查询单个工作流草稿（严格按 user_id + save_id 隔离）。
 */
export async function getWorkflowDraft(
  db: { select: Tx["select"] } | Tx,
  saveId: string,
  userId: string,
  workflowId: string,
): Promise<GovernanceWorkflowRow | null> {
  if (!isUuid(workflowId) || !isUuid(saveId) || !isUuid(userId)) {
    return null;
  }

  const [row] = await db
    .select()
    .from(governanceWorkflow)
    .where(
      and(
        eq(governanceWorkflow.id, workflowId),
        eq(governanceWorkflow.saveId, saveId),
        eq(governanceWorkflow.userId, userId),
      ),
    );
  return row ?? null;
}
