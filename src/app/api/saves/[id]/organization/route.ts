import { getSave } from "@/engine-client/saves";
import { readCharacter, readOrg } from "@/lib/org/load";
import { apiUser, fail, ok } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/saves/:id/organization — 组织树、岗位、版本与兼容状态（P1b-1）。
 *
 * 对应工单 §5 的 `GET /api/saves/[id]/organization`。**只读、不写档**。
 *
 * 返回的形状里区分两件事：
 * - `enabled`: 该存档是否启用了 `org_ext`（旧档为 false，走 P1a 投影）
 * - `pending`: 兼容投影里无法无损映射的人（启用后才有，旧档为空）
 *
 * 不返回权限派生——那是按人物算的，见 `/characters/[characterId]`。
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  const org = await readOrg(id, auth.user.id);
  if (!org) return fail(1, "该存档还没有 world.json", 404);

  return ok({
    saveId: org.saveId,
    turn: org.turn,
    enabled: org.ext !== null,
    /** 扩展版本；旧档为 null */
    orgRevision: org.ext?.revision ?? null,
    schemaVersion: org.ext?.schemaVersion ?? null,
    /** 组织视图（两种形态都走这一份，界面不必分叉） */
    units: org.view.units.map((u) => ({
      name: u.name,
      parent: u.parent ?? null,
      headcount: u.headcount,
      vacant: u.vacant,
      factions: u.factions,
      offices: u.offices.map((o) => ({
        name: o.name,
        department: o.department,
        holders: o.holders,
        duty: o.duty ?? null,
        boss: o.boss ?? null,
      })),
    })),
    /** 旧档字段不全（缺 roster / fen / since） */
    sparse: org.view.sparse,
    source: org.view.source,
    /** 启用后：无法无损映射的人物，等人处理（工单 §7「不任取首职」） */
    pending: org.projection?.pending ?? [],
  });
}
