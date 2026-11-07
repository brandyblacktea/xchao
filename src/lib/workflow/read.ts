/**
 * 治理工作流草稿的只读查询（C⑩ 新增；供单聊「口谕草稿」栏使用）。
 *
 * 后端 T07 切片一**没有读取接口**，这里只补只读：
 * - 必须同时按 `user_id + save_id` 过滤，避免跨用户/跨存档泄露；
 * - 单条成谕按 `source_message_id` 关联到 `message`，再按 `message.conversation_id`
 *   过滤本场单聊；
 * - 整段召见成谕的 `source_message_id` 为 null，直接按
 *   `governance_workflow.conversation_id` 过滤；两条来源用 OR 合并，页面仍是一个草稿栏；
 * - 只读，不写库、不加迁移、不改 `src/lib/workflow/draft.ts`。
 */

import { and, desc, eq, or } from "drizzle-orm";

import { getDb } from "@/db";
import { conversation, governanceWorkflow, message } from "@/db/schema";

import { isUuid } from "./draft";
import { routeClassificationDto } from "./route-protocol";

export interface WorkflowDraftView {
  id: string;
  title: string;
  oracleText: string;
  status: string;
  revision: number;
  sourceMessageId: string | null;
  /** single_message=本条成谕；summon=整段召见成谕；meeting_resolution=会议决议成旨 */
  sourceMode: string;
  /** 召见段；单条成谕为 null */
  summonNo: number | null;
  /** 会议成旨关联的决议草稿 ID；非会议来源为 null */
  resolutionDraftId: string | null;
  updatedAt: string;
  /** 与服务端 legacy/P2 门禁一致的只读分类 */
  protocolVersion: number;
  routeMode: string | null;
  routeClass: string;
  /** 开放旨意等提案类型（如 "edict_open"）；无 proposal 时为 null */
  proposalKind: string | null;
  /** 引擎未校验标记（如起草期引擎不可达/超时） */
  unverified: boolean;
  /** 起草被拒或不能执行的原因；正常起草为 null */
  rejectReason: string | null;
  /** 是否已执行 */
  executed: boolean;
  /** 执行时的存档版本；未执行为 null */
  executedVersion: number | null;
  /** 开放旨意是否缺少主办人（需要玩家在面板上补全） */
  needsActor: boolean;
}

export class WorkflowReadError extends Error {
  constructor(
    message: string,
    public code: number,
    public status: number,
  ) {
    super(message);
    this.name = "WorkflowReadError";
  }
}

/**
 * 列出某场单聊的治理草稿（按 updated_at 倒序）。
 *
 * `conversationId` 非 UUID → 400；会话不属于当前用户/存档 → 404（不泄露存在性）。
 */
export async function listWorkflowDrafts(
  saveId: string,
  userId: string,
  conversationId: string,
): Promise<WorkflowDraftView[]> {
  if (!isUuid(conversationId)) {
    throw new WorkflowReadError("conversationId 必须为合法 UUID", 2, 400);
  }

  const db = getDb();

  // 先确认会话属于当前用户与存档；跨用户/跨存档统一 404。
  const [conv] = await db
    .select({ id: conversation.id })
    .from(conversation)
    .where(
      and(
        eq(conversation.id, conversationId),
        eq(conversation.saveId, saveId),
        eq(conversation.userId, userId),
      ),
    )
    .limit(1);
  if (!conv) throw new WorkflowReadError("会话不存在", 1, 404);

  // left join：整段召见草稿没有 source_message_id，不能再用 inner join 把它们漏掉。
  // 单条草稿仍走 message.conversation_id；召见草稿走 workflow.conversation_id。
  const rows = await db
    .select({
      id: governanceWorkflow.id,
      title: governanceWorkflow.title,
      oracleText: governanceWorkflow.oracleText,
      status: governanceWorkflow.status,
      revision: governanceWorkflow.revision,
      sourceMessageId: governanceWorkflow.sourceMessageId,
      sourceMode: governanceWorkflow.sourceMode,
      summonNo: governanceWorkflow.summonNo,
      resolutionDraftId: governanceWorkflow.resolutionDraftId,
      updatedAt: governanceWorkflow.updatedAt,
      protocolVersion: governanceWorkflow.protocolVersion,
      routeMode: governanceWorkflow.routeMode,
      actionPayload: governanceWorkflow.actionPayload,
      executedVersion: governanceWorkflow.executedVersion,
    })
    .from(governanceWorkflow)
    .leftJoin(message, eq(message.id, governanceWorkflow.sourceMessageId))
    .where(
      and(
        eq(governanceWorkflow.saveId, saveId),
        eq(governanceWorkflow.userId, userId),
        or(
          // 整段召见：直接按工作流上的会话列过滤
          eq(governanceWorkflow.conversationId, conversationId),
          // 单条成谕：按来源消息所属会话过滤（message 侧仍做存档/用户校验）
          and(
            eq(message.conversationId, conversationId),
            eq(message.saveId, saveId),
            eq(message.userId, userId),
          ),
        ),
      ),
    )
    .orderBy(desc(governanceWorkflow.updatedAt));

  return rows.map((row) => {
    const payload =
      row.actionPayload && typeof row.actionPayload === "object" && !Array.isArray(row.actionPayload)
        ? (row.actionPayload as Record<string, unknown>)
        : null;

    const proposal =
      payload?.proposal && typeof payload.proposal === "object" && !Array.isArray(payload.proposal)
        ? (payload.proposal as Record<string, unknown>)
        : null;

    const proposalKind = typeof proposal?.kind === "string" ? proposal.kind : null;

    const unverified = Boolean(proposal?.unverified === true || payload?.unverified === true);

    let rejectReason: string | null = null;
    if (typeof payload?.rejectReason === "string" && payload.rejectReason.trim().length > 0) {
      rejectReason = payload.rejectReason.trim();
    } else if (typeof payload?.reject_reason === "string" && payload.reject_reason.trim().length > 0) {
      rejectReason = payload.reject_reason.trim();
    }

    const executed = row.executedVersion != null;
    const executedVersion = row.executedVersion != null ? Number(row.executedVersion) : null;

    const plan =
      proposal?.plan && typeof proposal.plan === "object" && !Array.isArray(proposal.plan)
        ? (proposal.plan as Record<string, unknown>)
        : null;
    const planActor = typeof plan?.actor === "string" ? plan.actor.trim() : "";
    const needsActor =
      proposalKind === "edict_open" &&
      (!planActor || proposal?.needsActor === true || payload?.needsActor === true);

    return {
      id: row.id,
      title: row.title,
      oracleText: row.oracleText,
      status: row.status,
      revision: row.revision,
      sourceMessageId: row.sourceMessageId,
      sourceMode: row.sourceMode,
      summonNo: row.summonNo,
      resolutionDraftId: row.resolutionDraftId ?? null,
      updatedAt: row.updatedAt.toISOString(),
      ...routeClassificationDto({
        protocolVersion: row.protocolVersion,
        routeMode: row.routeMode,
      }),
      proposalKind,
      unverified,
      rejectReason,
      executed,
      executedVersion,
      needsActor,
    };
  });
}
