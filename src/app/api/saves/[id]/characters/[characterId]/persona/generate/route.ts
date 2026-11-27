import { z } from "zod";

import { apiUser, fail, idempotencyKey, ok } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import {
  PersonaGenerateConfigError,
  PersonaGenerateModelError,
  PersonaGenerateNotConfiguredError,
  PersonaGenerateOutputError,
  PersonaGenerateValidationError,
  generatePersonaDraft,
  normalizeBrief,
} from "@/lib/chat/persona-generate";
import {
  PersonaTargetUnavailableError,
  resolvePersonaTargetForGeneration,
} from "@/lib/chat/persona-generate-target";
import { IdempotencyConflict, IdempotencyPending } from "@/engine-client/run";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/saves/:id/characters/:characterId/persona/generate
 *
 * 一句话生成个性与行事风格**草稿**（SPEC §4.9，D⑥ 工单）：
 * - 先鉴权，再复用 resolvePersonaTarget 校验存档与人物（跨用户/不存在 404），
 *   校验失败前不调用模型；
 * - 必带 Idempotency-Key；请求体 {brief}，trim 后 1–500 字；
 * - 成功只回 {persona,conduct}（不返回整张可覆盖表单），不写角色卡/聊天/世界。
 */

interface RouteContext {
  params: Promise<{ id: string; characterId: string }>;
}

const bodySchema = z.strictObject({ brief: z.string() });

export async function POST(request: Request, context: RouteContext): Promise<Response> {
  const area = "POST /api/saves/[id]/characters/[characterId]/persona/generate";
  try {
    const auth = await apiUser();
    if ("response" in auth) return auth.response;

    const { id, characterId } = await context.params;
    const target = await resolvePersonaTargetForGeneration(id, auth.user.id, characterId);
    if (!target) return fail(1, "找不到该人物或存档", 404);

    const key = idempotencyKey(request);
    if (!key) return fail(2, "写接口必须带 Idempotency-Key", 400);

    const raw = await request.json().catch(() => null);
    if (raw === null || typeof raw !== "object") return fail(2, "请求体须为 JSON 对象", 400);
    const parsed = bodySchema.safeParse(raw);
    if (!parsed.success) {
      return fail(2, parsed.error.issues[0]?.message ?? "请求体须为 {brief:string}", 400);
    }
    let brief: string;
    try {
      brief = normalizeBrief(parsed.data.brief);
    } catch (err) {
      if (err instanceof PersonaGenerateValidationError) return fail(2, err.message, 400);
      throw err;
    }

    const { draft, replayed } = await generatePersonaDraft({
      saveId: id,
      userId: auth.user.id,
      characterKey: target.stableId ?? `legacy:${target.name}`,
      characterName: target.name,
      brief,
      idempotencyKey: key,
    });
    return ok({ persona: draft.persona, conduct: draft.conduct, replayed });
  } catch (error) {
    // 引擎元数据/名册服务暂不可用 ≠ 人物不存在：503 + 可重试，不调用模型。
    if (error instanceof PersonaTargetUnavailableError) {
      return fail(1, error.message, 503, { reason: "service_unavailable" });
    }
    if (error instanceof PersonaGenerateValidationError) return fail(2, error.message, 400);
    // 稳定安全提示 + reason：只有未配置才引导设置页；不返回服务商响应/异常原文。
    if (error instanceof PersonaGenerateNotConfiguredError) {
      return fail(4, error.message, 200, { reason: error.reason });
    }
    if (error instanceof PersonaGenerateConfigError) {
      return fail(4, error.message, 200, { reason: error.reason });
    }
    if (error instanceof PersonaGenerateModelError) {
      return fail(4, error.message, 200, { reason: error.reason });
    }
    if (error instanceof PersonaGenerateOutputError) {
      return fail(4, error.message, 200, { reason: error.reason });
    }
    if (error instanceof IdempotencyConflict) return fail(409, error.message, 409);
    if (error instanceof IdempotencyPending) return fail(3, error.message, 409);
    return failFromError(error, { code: 1, area });
  }
}
