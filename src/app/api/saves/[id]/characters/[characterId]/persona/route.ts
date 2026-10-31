import { z } from "zod";

import { apiUser, fail, ok } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import { PERSONA_LIMITS, PERSONA_SCALES } from "@/lib/chat/persona-fields";
import {
  PersonaError,
  loadPersonaSnapshot,
  normalizePatch,
  resetPersonaSnapshot,
  resolvePersonaTarget,
  savePersonaSnapshot,
  type PersonaSnapshot,
  type PersonaTarget,
} from "@/lib/chat/persona-store";
import { OrgDataError } from "@/lib/org/schema";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET／PUT／DELETE /api/saves/:id/characters/:characterId/persona
 *
 * 角色人设编辑（SPEC §4.9「角色人设可改」）。只读写本存档的 `npc_card`：
 * - GET：当前生效值（本存档卡优先、其次全局卡）+ 是否已自定义；
 * - PUT：写本存档卡（首次从全局卡复制），`expectedUpdatedAt` 不符 → 409；
 * - DELETE：恢复默认（删本存档卡）。
 *
 * 边界：不推进回合、不调模型、不计召见轮数、不改任何数值；所有查询都按当前
 * 用户校验存档归属，跨用户一律 404。
 */

interface RouteContext {
  params: Promise<{ id: string; characterId: string }>;
}

const textField = (max: number, label: string) =>
  z.string().max(max, `${label}最多 ${max} 字`).nullable().optional();

const putBodySchema = z.strictObject({
  persona: textField(PERSONA_LIMITS.persona, "个性"),
  conduct: textField(PERSONA_LIMITS.conduct, "行事风格"),
  voice: textField(PERSONA_LIMITS.voice, "说话方式"),
  selfRef: textField(PERSONA_LIMITS.selfRef, "自称"),
  examples: z
    .array(z.string().max(PERSONA_LIMITS.example, `每组示例对话最多 ${PERSONA_LIMITS.example} 字`))
    .max(PERSONA_LIMITS.examplesMax, `示例对话最多 ${PERSONA_LIMITS.examplesMax} 组`)
    .optional(),
  /** 内容尺度（SPEC §3.7／§4.9）：四档，空 = 含蓄 */
  scale: z.enum(PERSONA_SCALES, { message: "尺度只能是庄重／含蓄／亲密／自定义" }).nullable().optional(),
  /** 「自定义」档的玩家描述，最长 300 字 */
  scaleNote: z
    .string()
    .max(PERSONA_LIMITS.scaleNote, `尺度说明最多 ${PERSONA_LIMITS.scaleNote} 字`)
    .nullable()
    .optional(),
  /** 读取时拿到的生效卡更新时间；没有卡时为 null。用于防止并发覆盖。 */
  expectedUpdatedAt: z
    .string()
    .nullable()
    .refine((value) => value === null || !Number.isNaN(Date.parse(value)), {
      message: "expectedUpdatedAt 不是合法时间",
    }),
});

function serialize(saveId: string, target: PersonaTarget, snapshot: PersonaSnapshot) {
  return {
    saveId,
    /** 稳定人物 ID；旧档不启用组织扩展时为 null */
    characterId: target.stableId,
    name: target.name,
    persona: snapshot.values.persona,
    conduct: snapshot.values.conduct,
    voice: snapshot.values.voice,
    selfRef: snapshot.values.selfRef,
    examples: snapshot.values.examples,
    scale: snapshot.values.scale,
    scaleNote: snapshot.values.scaleNote,
    /** 本存档是否已有自己的卡（false = 正在用全局默认） */
    customized: snapshot.customized,
    /** 生效卡更新时间；PUT 时原样带回，用于并发校验 */
    updatedAt: snapshot.updatedAt,
    /** 全局默认卡的五个字段（界面可展示「默认值」，恢复默认后回到这里） */
    defaults: snapshot.defaults,
    /** 字段上限，前端不必另抄一份 */
    limits: PERSONA_LIMITS,
  };
}

function mapError(error: unknown, area: string): Response {
  if (error instanceof PersonaError) return fail(error.code, error.message, error.status);
  if (error instanceof OrgDataError) return fail(3, error.message, 409);
  return failFromError(error, { code: 1, status: 500, area });
}

/** 鉴权 + 存档归属 + 人物解析；失败时直接返回响应。 */
async function resolve(
  context: RouteContext,
): Promise<{ saveId: string; target: PersonaTarget } | { response: Response }> {
  const auth = await apiUser();
  if ("response" in auth) return { response: auth.response };
  const { id, characterId } = await context.params;
  const target = await resolvePersonaTarget(id, auth.user.id, characterId);
  if (!target) return { response: fail(1, "找不到该人物或存档", 404) };
  return { saveId: id, target };
}

export async function GET(_request: Request, context: RouteContext): Promise<Response> {
  try {
    const resolved = await resolve(context);
    if ("response" in resolved) return resolved.response;
    const snapshot = await loadPersonaSnapshot(resolved.saveId, resolved.target.name);
    return ok(serialize(resolved.saveId, resolved.target, snapshot));
  } catch (error) {
    return mapError(error, "GET /api/saves/[id]/characters/[characterId]/persona");
  }
}

export async function PUT(request: Request, context: RouteContext): Promise<Response> {
  const area = "PUT /api/saves/[id]/characters/[characterId]/persona";
  try {
    const resolved = await resolve(context);
    if ("response" in resolved) return resolved.response;

    const raw = await request.json().catch(() => null);
    if (raw === null || typeof raw !== "object") {
      return fail(2, "请求体须为 JSON 对象", 400);
    }
    const parsed = putBodySchema.safeParse(raw);
    if (!parsed.success) {
      return fail(2, parsed.error.issues[0]?.message ?? "人设字段不合法", 400);
    }

    const { expectedUpdatedAt, ...fields } = parsed.data;
    const snapshot = await savePersonaSnapshot({
      saveId: resolved.saveId,
      name: resolved.target.name,
      patch: normalizePatch(fields),
      expectedUpdatedAt,
    });
    return ok(serialize(resolved.saveId, resolved.target, snapshot));
  } catch (error) {
    return mapError(error, area);
  }
}

export async function DELETE(_request: Request, context: RouteContext): Promise<Response> {
  try {
    const resolved = await resolve(context);
    if ("response" in resolved) return resolved.response;
    const snapshot = await resetPersonaSnapshot({
      saveId: resolved.saveId,
      name: resolved.target.name,
    });
    return ok(serialize(resolved.saveId, resolved.target, snapshot));
  } catch (error) {
    return mapError(error, "DELETE /api/saves/[id]/characters/[characterId]/persona");
  }
}
