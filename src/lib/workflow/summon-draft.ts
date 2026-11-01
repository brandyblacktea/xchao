/**
 * 整段召见成谕（T07 第三切片 P1 · 决策_传口谕召见成谕与拟旨状态_2026-11-01）。
 *
 * 与单条成谕（`draft.ts`）的分工：
 * - 单条成谕只取 `source_message_id` 那一条气泡的台词；
 * - 整段召见取**同一会话、同一 summonNo 下全部 status='done' 的消息**，
 *   逐条 `speechOnly` 后按 seq 升序组装成多轮台词，再交给 `story_interpret` 归纳。
 *
 * 纪律：
 * 1. 召见段以**数据库里的 `conversation.summon_no` 为准**，客户端只能给
 *    `expectedSummonNo` 做可选核对，不能直接指定要成谕哪一段。
 * 2. fail closed：先做本地预检（至少一条玩家台词，且去掉标点/填充词后仍有实质内容），
 *    再让模型判断 `sufficient`；任一关不过都不调模型/不建行。
 * 3. 去掉动作与心声（`speechOnly`），导演提示（director_note）不进入提示词。
 * 4. 去重在调模型之前完成：同一 (save, user, conversation, summonNo, intentType)
 *    已有未撤回行时直接返回；withdrawn 后可重建，rejected 继续占位。
 * 5. 只写 `governance_workflow`，不写世界、不动 save.version、不写 save_file。
 */

import { and, asc, eq, ne } from "drizzle-orm";

import {
  routeAvailability,
  runTask as realRunTask,
  type RouteAvailability,
  type TaskOutput,
} from "@/ai/runTask";
import { conversation, governanceWorkflow, message, type GovernanceWorkflowRow } from "@/db/schema";
import type { Tx } from "@/engine-client/dir";
import { payloadFingerprint } from "@/lib/api";
import { speechOnly } from "@/lib/chat/stage-directions";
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

/**
 * 召见里没有可交办的具体事项（仅有「去办」「遵旨」等应答）。
 *
 * 与模型失败分开：这是**内容不足**，不是模型/配置故障；code=2/400，
 * 带 `errorCode: "INSUFFICIENT_CONTEXT"` 供前端区分提示。
 */
export class InsufficientSummonContextError extends WorkflowError {
  constructor(
    message = "这段召见里没有可交办的具体事项，未创建草稿。请把要办的事交代清楚后再试。",
  ) {
    super(message, 2, 400, { errorCode: "INSUFFICIENT_CONTEXT" });
    this.name = "InsufficientSummonContextError";
  }
}

export interface CreateSummonOralDecreeInput {
  saveId: string;
  userId: string;
  conversationId: string;
  characterId: string;
  /** 显式意图类型；缺省按 oral_edict 落库。 */
  intentType?: string;
  /** 可选核对：与数据库当前 summonNo 不一致时拒办，避免拿旧页面成谕新一段召见。 */
  expectedSummonNo?: number;
  runTask?: typeof realRunTask;
  routeAvailability?: () => Promise<RouteAvailability>;
}

export interface SummonOralDecreeResult extends GovernanceWorkflowRow {
  deduplicated: boolean;
}

/** 召见台词里常见的应答/填充词；去掉后仍不足 2 字即视为没有可交办事项。 */
const SUMMON_FILLERS: readonly string[] = [
  "朕知道了",
  "知道了",
  "明白了",
  "臣遵旨",
  "遵旨",
  "领旨",
  "朕准了",
  "准了",
  "退下",
  "依议",
  "照办",
  "速办",
  "去办",
  "办吧",
  "好",
  "嗯",
  "准",
].sort((a, b) => b.length - a.length);

/**
 * 把台词收敛成「只用于判断有没有实质内容」的字符串：
 * 去掉标点、符号、空白，再去掉常见应答/填充词。
 */
export function summonSubstance(text: string): string {
  let normalized = text.replace(/[\p{P}\p{S}\s]/gu, "");
  for (const filler of SUMMON_FILLERS) {
    normalized = normalized.split(filler).join("");
  }
  return normalized;
}

function mapTitleFromModel(raw: unknown): string {
  try {
    return validateTitle(raw);
  } catch (err) {
    if (err instanceof WorkflowValidationError) {
      throw new ModelInterpretOutputError(
        `钦天监未能解析口谕，模型返回标题不合法（${err.message}），未创建草稿，请重试。`,
      );
    }
    throw err;
  }
}

function mapPayloadFromModel(raw: Record<string, unknown>): Record<string, unknown> {
  // sufficient 是模型自报的元字段，不进入要落库/执行的拟办载荷。
  const { sufficient: _sufficient, ...payload } = raw;
  try {
    return validateActionPayload(payload);
  } catch (err) {
    if (err instanceof WorkflowValidationError) {
      throw new ModelInterpretOutputError(
        `钦天监未能解析口谕，模型返回拟办载荷不合法（${err.message}），未创建草稿，请重试。`,
      );
    }
    throw err;
  }
}

interface SummonMessage {
  id: string;
  role: string;
  speech: string;
}

/**
 * 整段召见成谕：拉取同会话同召见段已完成消息 → 本地 fail closed →
 * 调一次 `story_interpret` → 严格校验回包 → 落一张 draft 草稿。
 */
export async function createSummonOralDecreeDraft(
  db: { select: Tx["select"]; insert: Tx["insert"] } | Tx,
  input: CreateSummonOralDecreeInput,
): Promise<SummonOralDecreeResult> {
  // 0. UUID 与字段格式硬守卫（跨用户/跨存档按 404 不泄露存在性）
  if (!isUuid(input.saveId) || !isUuid(input.userId)) {
    throw new WorkflowNotFoundError();
  }
  if (!isUuid(input.conversationId)) {
    throw new WorkflowValidationError("conversationId 必须为合法 UUID");
  }
  if (typeof input.characterId !== "string" || !input.characterId.trim()) {
    throw new WorkflowValidationError("characterId 不能为空");
  }
  if (
    input.expectedSummonNo !== undefined &&
    (!Number.isInteger(input.expectedSummonNo) || input.expectedSummonNo < 1)
  ) {
    throw new WorkflowValidationError("expectedSummonNo 必须为正整数");
  }

  // 1. 校验会话：单聊、active/paused、角色一致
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
    conv.characterId !== input.characterId
  ) {
    throw new WorkflowValidationError("会话/角色不合法，无法按召见成谕");
  }
  // 召见段只信数据库；客户端的 expectedSummonNo 只用于发现「页面已过期」。
  if (input.expectedSummonNo !== undefined && conv.summonNo !== input.expectedSummonNo) {
    throw new WorkflowValidationError(
      `召见段已变（当前第 ${conv.summonNo} 段，请求基于第 ${input.expectedSummonNo} 段），请刷新后再试`,
    );
  }

  // 2. 取同会话 + 同召见段 + 已完成 + 非空 body 的消息，按 seq 升序
  const rows = await db
    .select()
    .from(message)
    .where(
      and(
        eq(message.conversationId, input.conversationId),
        eq(message.saveId, input.saveId),
        eq(message.userId, input.userId),
        eq(message.summonNo, conv.summonNo),
        eq(message.status, "done"),
        ne(message.body, ""),
      ),
    )
    .orderBy(asc(message.seq));

  // 3. 每条只留台词；动作/心声不进 transcript，空台词消息不进上下文
  const summonMessages: SummonMessage[] = [];
  for (const row of rows) {
    const speech = speechOnly(row.body).trim();
    if (!speech) continue;
    summonMessages.push({ id: row.id, role: row.role, speech });
  }

  // 4. 本地 fail closed：至少一条玩家台词；去掉标点/填充词后仍有实质内容
  const playerSpeech = summonMessages
    .filter((m) => m.role === "player")
    .map((m) => m.speech)
    .join("\n");
  if (!playerSpeech || summonSubstance(playerSpeech).length < 2) {
    throw new InsufficientSummonContextError();
  }

  // 5. 组装 transcript：玩家=皇上，角色=会话人物名；指纹只含确定性字段
  const characterName = conv.characterName ?? "臣";
  const transcript = summonMessages
    .map((m) => `${m.role === "player" ? "皇上" : characterName}：${m.speech}`)
    .join("\n");
  const contextFingerprint = payloadFingerprint({
    conversationId: input.conversationId,
    summonNo: conv.summonNo,
    messages: summonMessages.map((m) => ({ id: m.id, role: m.role, speech: m.speech })),
  });

  const requestedIntent = typeof input.intentType === "string" ? input.intentType.trim() : "";
  const finalIntentType = requestedIntent || "oral_edict";

  // 6. 调模型前预查（防连点重复调用；rejected 仍占位，withdrawn 可重建）
  const existingWhere = and(
    eq(governanceWorkflow.saveId, input.saveId),
    eq(governanceWorkflow.userId, input.userId),
    eq(governanceWorkflow.conversationId, input.conversationId),
    eq(governanceWorkflow.summonNo, conv.summonNo),
    eq(governanceWorkflow.sourceMode, "summon"),
    ...(requestedIntent ? [eq(governanceWorkflow.intentType, requestedIntent)] : []),
    ne(governanceWorkflow.status, "withdrawn"),
  );
  const [existing] = await db.select().from(governanceWorkflow).where(existingWhere);
  if (existing) {
    return { ...existing, deduplicated: true };
  }

  // 7. 路由可用性（沿用单条成谕的 not_configured / config_error 区分）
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

  // 8. 同步调用一次 story_interpret（整段 transcript 作为台词输入）
  const prompt = buildStoryInterpretPrompt({ speechText: transcript });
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

  // 9. 解析 JSON（兼容 Markdown ``` fence）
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

  // 10. fail closed：模型自报 insufficient，一律不建行
  const payloadCandidate = isPlainObject(parsed.actionPayload) ? parsed.actionPayload : null;
  if (parsed.sufficient === false || payloadCandidate?.sufficient === false) {
    throw new InsufficientSummonContextError();
  }

  // 11. 口谕正文优先 oracleText，其次 actionPayload.summary；空/超长判为无效输出
  const oracleFromField = typeof parsed.oracleText === "string" ? parsed.oracleText.trim() : "";
  const oracleFromSummary =
    payloadCandidate && typeof payloadCandidate.summary === "string"
      ? payloadCandidate.summary.trim()
      : "";
  const oracleTextRaw = oracleFromField || oracleFromSummary;
  if (!oracleTextRaw) {
    throw new ModelInterpretOutputError(
      "钦天监未能解析口谕，模型未返回可用的口谕正文，未创建草稿，请重试。",
    );
  }
  let oracleText: string;
  try {
    oracleText = validateOracleText(oracleTextRaw);
  } catch (err) {
    if (err instanceof WorkflowValidationError) {
      throw new ModelInterpretOutputError(
        `钦天监未能解析口谕，模型返回的口谕正文不合法（${err.message}），未创建草稿，请重试。`,
      );
    }
    throw err;
  }

  const title = mapTitleFromModel(parsed.title);
  if (!payloadCandidate) {
    throw new ModelInterpretOutputError(
      "钦天监未能解析口谕，模型返回拟办载荷不是纯对象，未创建草稿，请重试。",
    );
  }
  const actionPayload = mapPayloadFromModel(payloadCandidate);

  const detectedIntentType =
    typeof parsed.detectedIntentType === "string" && parsed.detectedIntentType.trim()
      ? parsed.detectedIntentType.trim()
      : "oral_edict";
  // 不覆盖调用方指定的 intentType；仅把模型判断写入载荷，供界面展示（与单条成谕一致）。
  const payloadWithIntent = { ...actionPayload, detected_intent_type: detectedIntentType };
  try {
    validateActionPayload(payloadWithIntent);
  } catch (err) {
    if (err instanceof WorkflowValidationError) {
      throw new ModelInterpretOutputError(
        `钦天监未能解析口谕，模型返回拟办载荷超出上限，未创建草稿，请重试。`,
      );
    }
    throw err;
  }

  // 12. 插入；唯一索引兜底并发（withdrawn 后允许重建，rejected 继续占位）
  const inserted = await db
    .insert(governanceWorkflow)
    .values({
      saveId: input.saveId,
      userId: input.userId,
      sourceType: "chat",
      sourceMessageId: null,
      conversationId: input.conversationId,
      summonNo: conv.summonNo,
      contextFingerprint,
      sourceMode: "summon",
      intentType: finalIntentType,
      title,
      oracleText,
      actionPayload: payloadWithIntent,
      status: "draft",
      revision: 1,
    })
    .onConflictDoNothing()
    .returning();

  if (inserted.length > 0) {
    return { ...inserted[0]!, deduplicated: false };
  }

  // 并发已建：按 summon 维度查回（不报 23505）
  const [concurrent] = await db
    .select()
    .from(governanceWorkflow)
    .where(
      and(
        eq(governanceWorkflow.saveId, input.saveId),
        eq(governanceWorkflow.userId, input.userId),
        eq(governanceWorkflow.conversationId, input.conversationId),
        eq(governanceWorkflow.summonNo, conv.summonNo),
        eq(governanceWorkflow.sourceMode, "summon"),
        eq(governanceWorkflow.intentType, finalIntentType),
        ne(governanceWorkflow.status, "withdrawn"),
      ),
    );
  if (!concurrent) {
    throw new Error("并发写入后未查到已有召见成谕草稿");
  }
  return { ...concurrent, deduplicated: true };
}
