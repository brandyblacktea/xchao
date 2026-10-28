import { OrgDataError } from "@/lib/org/schema";
import { fail, ok } from "@/lib/api";

import {
  ChatError,
  type ChatRetryResult,
  type ChatSendResult,
  type ChatView,
} from "./service";

/**
 * 聊天接口的统一返回。
 *
 * 模型未配/生成失败时用 `code=4` + **仍带 data**：界面必须能拿到已保存的玩家消息
 * 与失败回复的 ID，才能只重试那条回复、而不是让玩家重发一遍。
 */
export function chatResult(data: ChatView | ChatSendResult | ChatRetryResult): Response {
  const failure = "send" in data
    ? data.send.status === "failed"
      ? data.send
      : null
    : "retry" in data
      ? data.retry.status === "failed"
        ? data.retry
        : null
      : null;
  if (failure) {
    return fail(4, failure.notice ?? failure.error ?? "角色回复生成失败", 200, data);
  }
  return ok(data);
}

/** 业务错误映射到统一信封；未知错误保留现有路由的 code=1 处理方式。 */
export function chatFail(error: unknown): Response {
  if (error instanceof OrgDataError) return fail(3, error.message, 409);
  if (error instanceof ChatError) return fail(error.code, error.message, error.status);
  return fail(1, error instanceof Error ? error.message : String(error));
}
