import { and, eq } from "drizzle-orm";

import { getDb } from "@/db";
import { resolutionDraft } from "@/db/schema";
import {
  IdempotencyConflict,
  IdempotencyPending,
  scopedIdempotencyKey,
  withIdempotency,
} from "@/engine-client/run";
import { apiUser, fail, idempotencyKey, ok, payloadFingerprint } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import { isUuid, WorkflowError } from "@/lib/workflow/draft";
import {
  computeRiskFingerprint,
  createMeetingResolutionDecreeDraft,
  findDuplicateRisks,
  DuplicateRiskError,
} from "@/lib/workflow/meeting-decree-draft";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/saves/:id/meetings/:meetingId/resolutions/:resolutionId/decree
 * 会议决议成旨生成治理草稿（T07-P2 A⑫ · 委员会裁决第三节与 SPEC §4.13）。
 *
 * 顺序：
 * 1. 鉴权；
 * 2. 按 user_id、save_id、meeting_id 限域读出 resolution_draft（读不到按404）；
 * 3. 查「可能重复」工作流，有命中回 409 DUPLICATE_RISK（附清单与 sha256 指纹）；
 *    客户端带 acknowledgeRisk: true 且指纹匹配后方可放行；
 * 4. withIdempotency 占幂等键（域 workflow，非事务）；
 * 5. 模型调用（runTask）在任何行锁与数据库事务之外；
 * 6. 经工作流起草服务插入草稿，冲突交给唯一索引处理并返回已有那条。
 *
 * 起草不写世界、不锁存档行、不动 save.version。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; meetingId: string; resolutionId: string }> },
): Promise<Response> {
  // 1. 鉴权
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  // 2. 幂等键必填
  const key = idempotencyKey(request);
  if (!key) return fail(2, "缺少或非法的 Idempotency-Key", 400);

  // 3. UUID 校验（非法 UUID 按 404 返回）
  const { id, meetingId, resolutionId } = await params;
  if (!isUuid(id) || !isUuid(meetingId) || !isUuid(resolutionId)) {
    return fail(1, "决议草稿不存在", 404);
  }

  let body: {
    intentType?: unknown;
    acknowledgeRisk?: unknown;
    riskFingerprint?: unknown;
  } = {};
  try {
    const raw = await request.text();
    if (raw.trim()) {
      body = JSON.parse(raw);
    }
  } catch {
    return fail(2, "请求体必须为合法 JSON", 400);
  }

  // 4. 按 user_id、save_id、meeting_id 限域读出 resolution_draft
  const [resolution] = await getDb()
    .select()
    .from(resolutionDraft)
    .where(
      and(
        eq(resolutionDraft.id, resolutionId),
        eq(resolutionDraft.userId, auth.user.id),
        eq(resolutionDraft.saveId, id),
        eq(resolutionDraft.meetingId, meetingId),
      ),
    );
  if (!resolution) {
    return fail(1, "决议草稿不存在", 404);
  }

  // 5. 「可能重复」检查（在占幂等键与调模型前）
  const sourceMessageIds = Array.isArray(resolution.sourceMessageIds)
    ? (resolution.sourceMessageIds as string[])
    : [];
  const duplicateRisks = await findDuplicateRisks(getDb(), {
    saveId: id,
    userId: auth.user.id,
    meetingId,
    resolutionDraftId: resolutionId,
    sourceMessageIds,
  });

  const acknowledgeRisk = body.acknowledgeRisk === true;
  const providedFingerprint =
    typeof body.riskFingerprint === "string" ? body.riskFingerprint.trim() : "";

  if (duplicateRisks.length > 0) {
    const riskFingerprint = computeRiskFingerprint(duplicateRisks);
    if (!acknowledgeRisk || providedFingerprint !== riskFingerprint) {
      return fail(409, "DUPLICATE_RISK", 409, {
        errorCode: "DUPLICATE_RISK",
        risks: duplicateRisks,
        riskFingerprint,
      });
    }
  }

  // 6. withIdempotency 占幂等键（域 workflow，非事务）
  const scopedKey = scopedIdempotencyKey("workflow", auth.user.id, id, key);
  const fp = payloadFingerprint({
    saveId: id,
    meetingId,
    resolutionId,
    intentType: typeof body.intentType === "string" ? body.intentType : null,
    acknowledgeRisk,
    riskFingerprint: providedFingerprint || null,
  });

  try {
    const { replayed, value } = await withIdempotency(
      scopedKey,
      auth.user.id,
      async () => {
        return createMeetingResolutionDecreeDraft(getDb(), {
          saveId: id,
          userId: auth.user.id,
          meetingId,
          resolutionId,
          resolution,
          intentType: typeof body.intentType === "string" ? body.intentType : undefined,
          acknowledgeRisk,
          riskFingerprint: providedFingerprint || undefined,
        });
      },
      getDb(),
      fp,
    );

    return ok({ ...value, replayed });
  } catch (err) {
    if (err instanceof DuplicateRiskError) {
      return fail(err.code, err.message, err.status, err.details);
    }
    if (err instanceof WorkflowError) {
      return fail(err.code, err.message, err.status, err.details);
    }
    if (err instanceof IdempotencyConflict) return fail(409, err.message, 409);
    if (err instanceof IdempotencyPending) return fail(3, err.message, 409);
    return failFromError(err, {
      code: 1,
      area: "POST /api/saves/:id/meetings/:meetingId/resolutions/:resolutionId/decree",
    });
  }
}
