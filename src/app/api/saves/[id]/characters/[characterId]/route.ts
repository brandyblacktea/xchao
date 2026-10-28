import { OrgDataError } from "@/lib/org/schema";
import { readCharacter } from "@/lib/org/load";
import { READINESS_CN } from "@/lib/org/authority";
import { apiUser, fail, ok } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/saves/:id/characters/:characterId — 同一人物的全部任职与权限来源（P1b-1）。
 *
 * 对应工单 §5 的 `GET /api/saves/[id]/characters/[characterId]`。
 *
 * `characterId` **同时接受稳定人物 ID 与旧姓名**——工单要求「旧姓名链接经绑定解析」，
 * 所以旧的 `?name=顾惜珠` 式链接不能断。
 *
 * 权限部分只回「能办什么 + 为什么不能办」，**不含任何成功率**
 * （本期的权责匹配数值设计在 W5c）。
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string; characterId: string }> },
) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id, characterId } = await params;
  try {

  // Next 已解码路径参数，不能再次解码含百分号的人名。
  const key = characterId;
  const c = await readCharacter(id, auth.user.id, key);
  if (!c) return fail(1, `找不到人物：${key}（或重名冲突，需指定稳定 ID）`, 404);

  return ok({
    saveId: c.saveId,
    turn: c.turn,
    /** 稳定人物 ID；旧档尚未启用扩展时为 null */
    characterId: c.characterId,
    /** 姓名（旧档只有这个） */
    name: c.name,
    actionChecks: c.actionChecks,
    /** 兼容投影里的任职行 */
    posts: c.rows.map((r) => ({
      characterId: r.characterId ?? null,
      appointmentId: r.appointmentId ?? null,
      positionId: r.positionId ?? null,
      org: r.org,
      post: r.post,
      fen: r.fen,
      since: r.since ?? null,
      duty: r.duty ?? null,
      boss: r.boss ?? null,
    })),
    /** 权限派生；旧档为 null（尚未启用扩展，无权限数据） */
    authority: c.authority
      ? {
          appointments: c.authority.appointments.map((a) => ({
            id: a.id,
            positionId: a.positionId,
            startTurn: a.startTurn,
            endTurn: a.endTurn ?? null,
            primary: a.primary,
            source: a.source,
          })),
          powers: c.authority.powers.map((p) => ({
            powerId: p.powerId,
            actions: p.actions,
            source: p.source,
            sourceId: p.sourceId,
            unitScope: p.unitScope,
            objectScope: p.objectScope,
            excludedUnitScope: p.excludedUnitScope ?? [],
            excludedObjectScope: p.excludedObjectScope ?? [],
            ledger: p.ledger ?? null,
            limitAmount: p.limitAmount ?? null,
            limitUnit: p.limitUnit ?? null,
            basis: p.basis ?? null,
          })),
          /** 无法确定的冲突，等人处理（工单 §4：不猜） */
          conflicts: c.authority.conflicts,
          /** 未配置项（岗位没配权力等） */
          unconfigured: c.authority.unconfigured,
          orgRevision: c.authority.orgRevision,
        }
      : null,
    /** 可读标签，前端不用自己映射 */
    readinessLabels: READINESS_CN,
  });
  } catch (error) {
    if (error instanceof OrgDataError) return fail(3, error.message, 409);
    throw error;
  }
}
