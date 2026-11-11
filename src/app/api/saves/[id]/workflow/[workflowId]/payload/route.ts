import { getSave } from "@/engine-client/saves";
import { getDb } from "@/db";
import { apiUser, fail, ok } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import { payloadConfirmationFingerprint } from "@/lib/workflow/confirmation";
import { getWorkflowDraft, isPlainObject, isUuid, WorkflowError } from "@/lib/workflow/draft";
import { buildExecutablePayload } from "@/lib/workflow/payload";
import { assertLegacyWorkflowRoute } from "@/lib/workflow/legacy-route-guard";
import { checkPlan, OpenError, WORLDLY } from "@/ai/open-parse";
import { loadFiles } from "@/engine-client/dir";
import { resolveOrgTrialRun } from "@/lib/workflow/org-preview";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/saves/:id/workflow/:workflowId/payload
 * 只读预览/构建可执行载荷（T07 第二切片 R5 · 补充契约 §4.1）。
 *
 * 契约：
 * 1. 只读：不写库、不调模型、不需要幂等键；
 * 2. 鉴权与 `user_id + save_id` 隔离同现有 workflow 路由；
 * 3. 成功返回 `workflowId / revision / kind / preview / actionPayload / previewPayloadFp`，
 *    供界面在批准前展示；`previewPayloadFp` 必须原样带给 `.../payload/confirm`（R10）；
 * 4. 构建失败回 400 + `errorCode`（PAYLOAD_INCOMPLETE / PAYLOAD_UNSUPPORTED / PAYLOAD_INVALID）
 *    与 `missing`；版本/状态不允许预览回 409（REVISION_CONFLICT / INVALID_STATE）。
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

  let body: { expectedRevision?: unknown; proposal?: unknown };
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
      return fail(409, `当前工作流状态（${row.status}）不允许预览可执行载荷`, 409, {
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

    // 只读构建：proposal 未传时读当前行 actionPayload.proposal；传了（含 null）则覆盖。
    // 世界一律取自服务端在存档锁内/存档文件读到的世界状态。
    const built = buildExecutablePayload(row.actionPayload, body.proposal, { world });
    if (!built.ok) {
      return fail(2, built.message, 400, {
        errorCode: built.errorCode,
        missing: built.missing,
      });
    }

    // R10：预览同时返回确认指纹。确认接口（.../payload/confirm）拿它核对
    // 「玩家看到的这份载荷」与「重新构建出的这份载荷」是否仍是同一份。
    const previewPayloadFp = payloadConfirmationFingerprint({
      userId: auth.user.id,
      saveId: id,
      workflowId,
      revision: row.revision,
      oracleText: row.oracleText,
      actionPayload: built.actionPayload,
    });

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

    const previewNotes = [
      ...(built.preview.notes ?? []),
      ...(estimate ? ["估价仅供参考，实际由引擎结算时的世界决定"] : []),
      ...(orgTrial ? orgTrial.notes : []),
    ];
    // 去重保留相对顺序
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
      ...(estimate ? { estimate, estimateVersion } : {}),
      ...(orgTrial ? { undoBlocked: orgTrial.undoBlocked, trialRun: orgTrial.trialRun } : {}),
    });
  } catch (err) {
    if (err instanceof WorkflowError) {
      return fail(err.code, err.message, err.status, err.details);
    }
    return failFromError(err, { code: 1, area: "POST /api/saves/:id/workflow/:workflowId/payload" });
  }
}
