import { getSave } from "@/engine-client/saves";
import { getDb } from "@/db";
import { apiUser, fail, ok } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import {
  issuePayloadConfirmation,
  payloadConfirmationFingerprint,
  PayloadConfirmationError,
} from "@/lib/workflow/confirmation";
import { getWorkflowDraft, isPlainObject, isUuid, WorkflowError } from "@/lib/workflow/draft";
import { buildExecutablePayload } from "@/lib/workflow/payload";
import { assertLegacyWorkflowRoute } from "@/lib/workflow/legacy-route-guard";
import { checkPlan, OpenError, WORLDLY } from "@/ai/open-parse";
import { loadFiles } from "@/engine-client/dir";
import { resolveOrgTrialRun } from "@/lib/workflow/org-preview";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/saves/:id/workflow/:workflowId/payload/confirm
 * 玩家确认拟执行内容后签发短期确认令牌（T07 第二切片 R10 · 修订契约 §4）。
 *
 * 契约：
 * 1. **只读**：不写库、不改状态/revision、不调模型；仅签发无状态 HMAC 令牌；
 * 2. 鉴权与 `user_id + save_id` 隔离同预览/草稿路由；
 * 3. 请求体 `{ expectedRevision?, previewPayloadFp, proposal? }`：
 *    - `previewPayloadFp` 必填，来自预览接口；
 *    - 服务端按当前行重建同一载荷并重算指纹，与 `previewPayloadFp` 不符 → 409 PREVIEW_STALE；
 *    - `proposal` 用于玩家在预览后补参，语义同预览接口（给了就覆盖库里的 proposal）；
 * 4. 状态只允许 `draft / awaiting_review`；版本不符 409 `REVISION_CONFLICT`；
 *    构建失败 400 + `PAYLOAD_*`；
 * 5. 成功返回 `{ workflowId, revision, kind, preview, actionPayload, previewPayloadFp,
 *    confirmationToken, expiresAt }`；令牌 30 分钟有效，绑定
 *    `userId/saveId/workflowId/revision/oracleText/actionPayload`。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; workflowId: string }> },
): Promise<Response> {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id, workflowId } = await params;
  // 路径参数非法 UUID 直接回 404，不让数据库类型转换错误变成 500
  if (!isUuid(id)) return fail(1, "存档不存在", 404);
  if (!isUuid(workflowId)) return fail(1, "工作流草稿不存在", 404);

  const saveRow = await getSave(auth.user.id, id);
  if (!saveRow) return fail(1, "存档不存在", 404);

  let body: { expectedRevision?: unknown; previewPayloadFp?: unknown; proposal?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(2, "请求体必须为合法 JSON", 400);
  }

  if (
    body.expectedRevision !== undefined &&
    (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision))
  ) {
    return fail(2, "expectedRevision 参数必须为整数", 400);
  }
  if (
    typeof body.previewPayloadFp !== "string" ||
    body.previewPayloadFp.trim().length === 0 ||
    body.previewPayloadFp.length > 128
  ) {
    return fail(2, "缺少或非法的 previewPayloadFp（请先调用预览接口）", 400);
  }
  if (body.proposal !== undefined && body.proposal !== null && !isPlainObject(body.proposal)) {
    return fail(2, "proposal 必须为纯对象或 null", 400);
  }

  try {
    const row = await getWorkflowDraft(getDb(), id, auth.user.id, workflowId);
    if (!row) return fail(1, "工作流草稿不存在", 404);

    assertLegacyWorkflowRoute(row);

    if (body.expectedRevision !== undefined && row.revision !== body.expectedRevision) {
      return fail(409, "草稿版本冲突，请刷新后重试", 409, {
        errorCode: "REVISION_CONFLICT",
        revision: row.revision,
        expectedRevision: body.expectedRevision,
      });
    }
    if (row.status !== "draft" && row.status !== "awaiting_review") {
      return fail(409, `当前工作流状态（${row.status}）不允许确认可执行载荷`, 409, {
        errorCode: "INVALID_STATE",
        status: row.status,
      });
    }

    const files = await loadFiles(getDb(), id, ["world.json"]);
    let world: any = null;
    if (files["world.json"]) {
      try {
        world = JSON.parse(files["world.json"].toString("utf8"));
      } catch {
        world = null;
      }
    }

    // 与预览接口完全相同的只读构建（同一行、同一 body.proposal，服务端世界传入）。
    const built = buildExecutablePayload(row.actionPayload, body.proposal, { world });
    if (!built.ok) {
      return fail(2, built.message, 400, {
        errorCode: built.errorCode,
        missing: built.missing,
      });
    }

    const previewPayloadFp = payloadConfirmationFingerprint({
      userId: auth.user.id,
      saveId: id,
      workflowId,
      revision: row.revision,
      oracleText: row.oracleText,
      actionPayload: built.actionPayload,
    });

    // 玩家看到的是预览时的那份载荷；若此刻重建结果已不同（改稿/并发），必须重新预览。
    if (previewPayloadFp !== body.previewPayloadFp) {
      return fail(409, "拟执行内容已变化，请重新预览后再确认", 409, {
        errorCode: "PREVIEW_STALE",
        revision: row.revision,
      });
    }

    let estimate: any = undefined;
    let estimateVersion: number | undefined = undefined;

    if (Array.isArray(built.actionPayload.argv) && built.actionPayload.argv[0] === "open") {
      const openWorld = world ?? {};
      estimateVersion = saveRow.version;

      const planRaw =
        (built.actionPayload.proposal as any)?.plan ??
        (built.actionPayload.argv[2] ? JSON.parse(built.actionPayload.argv[2]) : null);
      const edictText = row.oracleText || (typeof built.actionPayload.note === "string" ? built.actionPayload.note : "");

      try {
        const rawEstimate = await checkPlan(edictText, planRaw, world ?? {});
        const isExtreme = Array.isArray(planRaw?.ops) && planRaw.ops.some((o: any) => o?.tier === "极");
        const isShiwai = WORLDLY.some((x) => edictText.includes(x) || (planRaw?.title || "").includes(x));
        estimate = {
          ...rawEstimate,
          cost: rawEstimate.cost,
          dc: rawEstimate.dc,
          cards: planRaw?.ops?.length ?? 0,
          cardCount: planRaw?.ops?.length ?? 0,
          isExtreme,
          isShiwai,
          是否极档: isExtreme,
          是否世外之事: isShiwai,
          note: "估价仅供参考，实际由引擎结算时的世界决定",
        };
      } catch (err: any) {
        const reason = err instanceof OpenError ? err.message : (err instanceof Error ? err.message : String(err));
        return fail(2, `开放旨意校验未通过：${reason}`, 400, {
          errorCode: "PAYLOAD_INVALID",
          reason,
        });
      }
    }

    let orgTrial: Awaited<ReturnType<typeof resolveOrgTrialRun>> = null;
    if (Array.isArray(built.actionPayload.argv)) {
      orgTrial = await resolveOrgTrialRun(id, built.actionPayload.argv, getDb());
    }

    const issued = issuePayloadConfirmation({
      userId: auth.user.id,
      saveId: id,
      workflowId,
      revision: row.revision,
      oracleText: row.oracleText,
      actionPayload: built.actionPayload,
    });

    const previewNotes = [
      ...(built.preview.notes ?? []),
      ...(estimate ? ["估价仅供参考，实际由引擎结算时的世界决定"] : []),
      ...(orgTrial ? orgTrial.notes : []),
    ];
    const uniqueNotes = Array.from(new Set(previewNotes));

    const preview = {
      ...built.preview,
      ...(estimate ? { estimate, estimateVersion } : {}),
      ...(orgTrial
        ? {
            trialRun: orgTrial.trialRun,
            undoBlocked: orgTrial.undoBlocked,
            ...(orgTrial.host ? { host: orgTrial.host } : {}),
            ...(orgTrial.cosigner ? { cosigner: orgTrial.cosigner } : {}),
          }
        : {}),
      notes: uniqueNotes,
    };

    return ok({
      workflowId,
      revision: row.revision,
      kind: built.kind,
      preview,
      actionPayload: built.actionPayload,
      previewPayloadFp,
      confirmationToken: issued.token,
      expiresAt: issued.expiresAt,
      ...(estimate ? { estimate, estimateVersion } : {}),
      ...(orgTrial ? { undoBlocked: orgTrial.undoBlocked, trialRun: orgTrial.trialRun } : {}),
    });
  } catch (err) {
    if (err instanceof PayloadConfirmationError) {
      // 线上缺签名密钥等配置问题：fail closed，不签发令牌。
      return fail(2, err.message, 400, { errorCode: err.errorCode });
    }
    if (err instanceof WorkflowError) {
      return fail(err.code, err.message, err.status, err.details);
    }
    return failFromError(err, {
      code: 1,
      area: "POST /api/saves/:id/workflow/:workflowId/payload/confirm",
    });
  }
}
