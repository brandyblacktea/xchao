/**
 * 治理工作流草稿的只读查询（C⑩ 新增；供单聊「口谕草稿」栏使用）。
 *
 * 后端 T07 切片一**没有读取接口**，这里只补只读：
 * - 必须同时按 `user_id + save_id` 过滤，避免跨用户/跨存档泄露；
 * - 表里没有 `conversation_id` 列，草稿按 `source_message_id` 关联到 `message`，
 *   再按 `message.conversation_id` 过滤本场单聊；
 * - 只读，不写库、不加迁移、不改 `src/lib/workflow/draft.ts`。
 */

import { and, desc, eq } from "drizzle-orm";

import { getDb } from "@/db";
import { conversation, governanceWorkflow, message } from "@/db/schema";

import { isUuid } from "./draft";

export interface WorkflowDraftView {
  id: string;
  title: string;
  oracleText: string;
  status: string;
  revision: number;
  sourceMessageId: string | null;
  updatedAt: string;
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

  const rows = await db
    .select({
      id: governanceWorkflow.id,
      title: governanceWorkflow.title,
      oracleText: governanceWorkflow.oracleText,
      status: governanceWorkflow.status,
      revision: governanceWorkflow.revision,
      sourceMessageId: governanceWorkflow.sourceMessageId,
      updatedAt: governanceWorkflow.updatedAt,
    })
    .from(governanceWorkflow)
    .innerJoin(message, eq(message.id, governanceWorkflow.sourceMessageId))
    .where(
      and(
        eq(governanceWorkflow.saveId, saveId),
        eq(governanceWorkflow.userId, userId),
        eq(message.conversationId, conversationId),
        eq(message.saveId, saveId),
        eq(message.userId, userId),
      ),
    )
    .orderBy(desc(governanceWorkflow.updatedAt));

  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    oracleText: row.oracleText,
    status: row.status,
    revision: row.revision,
    sourceMessageId: row.sourceMessageId,
    updatedAt: row.updatedAt.toISOString(),
  }));
}
