/**
 * 治理工作流草稿与流转逻辑（T07 切片一 · 契约 §2）。
 *
 * 核心契约：
 * 1. 本切片只管起草与元数据流转，绝对不写世界、不动 save.version、不写 save_file、不持 save 行锁。
 * 2. 传口谕同步调用 runTask("story_interpret")，并在调用模型前预查去重（防连点重复调用模型）。
 * 3. 剥离动作与心声，只有台词进入 oracle_text。
 * 4. 修改草稿、御览、驳回、撤回均走 revision CAS；跨用户/跨存档返回 404。
 */

import { and, eq, ne, sql } from "drizzle-orm";

import { runTask, type TaskOutput } from "@/ai/runTask";
import { appUser, conversation, governanceWorkflow, message, type GovernanceWorkflowRow } from "@/db/schema";
import { type Tx } from "@/engine-client/dir";
import { speechOnly } from "@/lib/chat/stage-directions";
import { buildStoryInterpretPrompt } from "@/prompts/story-interpret";

export class WorkflowError extends Error {
  constructor(
    message: string,
    public code: number,
    public status: number,
  ) {
    super(message);
    this.name = "WorkflowError";
  }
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
  constructor(message: string) {
    super(message, 2, 400);
    this.name = "WorkflowValidationError";
  }
}

export class ModelInterpretError extends WorkflowError {
  constructor(message = "钦天监未能解析口谕，未创建草稿，请重试") {
    super(message, 4, 503);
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

  // 5. 同步调用一次 story_interpret
  const prompt = buildStoryInterpretPrompt({
    speechText: cleanSpeech,
    oracleTextOverride: input.oracleTextOverride,
  });

  let taskRes: TaskOutput;
  try {
    taskRes = await runTask({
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

  if (!taskRes || !taskRes.text) {
    throw new ModelInterpretError();
  }

  // 6. 解析模型 JSON
  let parsed: any;
  try {
    let raw = taskRes.text.trim();
    if (raw.startsWith("```")) {
      raw = raw.replace(/^```[a-z]*\n?/i, "").replace(/\n?```$/i, "").trim();
    }
    parsed = JSON.parse(raw);
  } catch {
    throw new ModelInterpretError();
  }

  if (!parsed || typeof parsed !== "object") {
    throw new ModelInterpretError();
  }

  const title = typeof parsed.title === "string" && parsed.title.trim()
    ? parsed.title.trim()
    : "口谕拟办草稿";
  const detectedIntentType = typeof parsed.detectedIntentType === "string" && parsed.detectedIntentType.trim()
    ? parsed.detectedIntentType.trim()
    : "oral_edict";
  const actionPayload = parsed.actionPayload && typeof parsed.actionPayload === "object"
    ? parsed.actionPayload
    : {};
  actionPayload.detected_intent_type = detectedIntentType;

  const finalIntentType = input.intentType?.trim() || "oral_edict";

  // 7. 写入数据库，利用唯一索引 ON CONFLICT DO NOTHING 防并发重复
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
}

/**
 * 修改草稿并首次/重新送审（契约 §2.3）。
 * 状态由 draft 或 awaiting_review 流转为 awaiting_review，revision + 1。
 */
export async function updateWorkflowDraft(
  tx: Tx,
  input: UpdateWorkflowDraftInput,
): Promise<GovernanceWorkflowRow> {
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
  if (row.status === "approved" || row.status === "rejected" || row.status === "withdrawn") {
    throw new InvalidStateError("当前工作流状态不允许修改草稿");
  }
  if (row.revision !== input.expectedRevision) {
    throw new RevisionConflictError();
  }

  const patch: Record<string, any> = {
    status: "awaiting_review",
    revision: row.revision + 1,
    updatedAt: sql`now()`,
  };
  if (input.title !== undefined) patch.title = input.title;
  if (input.oracleText !== undefined) patch.oracleText = input.oracleText;
  if (input.actionPayload !== undefined) patch.actionPayload = input.actionPayload;

  const [updated] = await tx
    .update(governanceWorkflow)
    .set(patch)
    .where(
      and(
        eq(governanceWorkflow.id, input.workflowId),
        eq(governanceWorkflow.saveId, input.saveId),
        eq(governanceWorkflow.userId, input.userId),
        eq(governanceWorkflow.revision, input.expectedRevision),
      ),
    )
    .returning();

  if (!updated) {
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
}

/**
 * 御览或驳回草稿（契约 §2.4）。
 * 仅允许在 awaiting_review 状态下执行，流转至 approved 或 rejected，revision + 1。
 */
export async function reviewWorkflowDraft(
  tx: Tx,
  input: ReviewWorkflowDraftInput,
): Promise<GovernanceWorkflowRow> {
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
  if (row.status !== "awaiting_review") {
    throw new InvalidStateError(`当前工作流状态（${row.status}）不允许御览或驳回`);
  }
  if (row.revision !== input.expectedRevision) {
    throw new RevisionConflictError();
  }

  const targetStatus = input.action === "approve" ? "approved" : "rejected";
  const [updated] = await tx
    .update(governanceWorkflow)
    .set({
      status: targetStatus,
      revision: row.revision + 1,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(governanceWorkflow.id, input.workflowId),
        eq(governanceWorkflow.saveId, input.saveId),
        eq(governanceWorkflow.userId, input.userId),
        eq(governanceWorkflow.revision, input.expectedRevision),
        eq(governanceWorkflow.status, "awaiting_review"),
      ),
    )
    .returning();

  if (!updated) {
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
      ),
    )
    .returning();

  if (!updated) {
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
