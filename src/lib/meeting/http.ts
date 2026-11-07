import { IdempotencyConflict, IdempotencyPending } from "@/engine-client/run";
import { OrgDataError } from "@/lib/org/schema";
import { fail, ok } from "@/lib/api";

import {
  MeetingError,
  type MeetingPlayerMessageResult,
  type MeetingResolutionResult,
  type MeetingRoundStartResult,
  type MeetingSpeechResult,
  type MeetingSummaryResult,
  type MeetingView,
} from "./service";

/**
 * 会议接口的统一信封。
 *
 * 模型未配/生成失败/纪要未配时返回 `code=4` **且仍带 data**：
 * 界面要拿到会议、失败发言或纪要设置入口，不能只看到一句错误。
 */
export function meetingResult(
  data:
    | MeetingView
    | MeetingRoundStartResult
    | MeetingSpeechResult
    | MeetingSummaryResult
    | MeetingResolutionResult
    | MeetingPlayerMessageResult,
): Response {
  if ("speech" in data && data.speech?.status === "failed" && !data.speech.discarded) {
    return fail(4, data.speech.notice ?? data.speech.error ?? "会议发言生成失败", 200, data);
  }
  if ("summaryRequest" in data && !["done", "replayed"].includes(data.summaryRequest.status)) {
    return fail(
      data.summaryRequest.status === "invalid" ? 3 : 4,
      data.summaryRequest.notice ?? data.summaryRequest.error ?? "会议纪要生成失败",
      200,
      data,
    );
  }
  return ok(data);
}

export function meetingFail(error: unknown): Response {
  if (error instanceof OrgDataError) return fail(3, error.message, 409);
  if (error instanceof MeetingError) return fail(error.code, error.message, error.status);
  if (error instanceof IdempotencyConflict) return fail(409, error.message, 409);
  if (error instanceof IdempotencyPending) return fail(3, error.message, 409);
  return fail(1, error instanceof Error ? error.message : String(error));
}
