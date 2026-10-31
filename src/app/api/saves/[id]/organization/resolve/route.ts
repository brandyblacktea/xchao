import { readOrg } from "@/lib/org/load";
import { resolveRouteSubject } from "@/lib/org/deliver";
import { resolveHolder } from "@/lib/org/dispatch";
import { readOrgExt } from "@/lib/org/schema";
import { loadFiles } from "@/engine-client/dir";
import { getDb } from "@/db";
import { getSave } from "@/engine-client/saves";
import { apiUser, fail, ok } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/saves/:id/organization/resolve —— 解析「这条路由会投给谁」（P1b-2 工单 §7）。
 *
 * **只读、不写档、不掷骰**。存在的理由有三个：
 * 1. 界面要在核对阶段显示「派单对象」，而不是执行完才知道投给了谁；
 * 2. 同名岗位跨组织时，玩家必须能先看到「歧义」并去指定组织，而不是事后发现投错人；
 * 3. 验收需要一条可直接调用的解析入口，用来证明「按组织 ID → 岗位 ID → 当前任职者」
 *    这条链在真存档上成立（而不是只在单测的 fixture 上成立）。
 *
 * 三种入参形态：
 * - `{ subject: "钦天监" }` 组织名或岗位名（与路由表同形）；
 * - `{ unitId, positionId }` 明确引用（最不容易误判）；
 * - `{ subject: "@被劾", eventOwner: "温若兰" }` 事件对象。
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const org = await readOrg(id, auth.user.id);
  if (!org) return fail(1, "存档不存在", 404);
  if (!org.ext) return fail(3, "该存档尚未启用组织扩展，派单解析需要组织权威", 200);

  let body: { subject?: unknown; unitId?: unknown; positionId?: unknown; eventOwner?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(2, "请求体不是合法 JSON", 400);
  }

  const ext = org.ext;
  const turn = org.turn;

  // 明确引用：组织/岗位 ID 直接走 `resolveHolder`（防串人的那一层）
  if (typeof body.unitId === "string" && typeof body.positionId === "string") {
    const r = resolveHolder(ext, { unitId: body.unitId, positionId: body.positionId, role: "host" }, turn);
    return ok({ resolved: r.ok, via: "明确引用 (unitId+positionId)", ...(r.ok ? r : { reason: r.reason, message: r.message }) });
  }

  // 名字解析：与路由表同一套规则
  if (typeof body.subject !== "string" || !body.subject) {
    return fail(2, "须给 subject（组织名/岗位名）或 unitId+positionId", 400);
  }
  const eventOwner = typeof body.eventOwner === "string" && body.eventOwner ? body.eventOwner : null;
  const r = resolveRouteSubject(ext, body.subject, turn, eventOwner);

  // 同名岗位跨组织时，把候选一并列出，供界面直接让玩家选（不猜）
  const candidates = r.ok
    ? []
    : ext.positions
        .filter((p) => p.name === body.subject)
        .flatMap((p) => {
          const u = ext.units.find((x) => x.id === p.unitId);
          // 已撤编的组织不算候选（它本来就不参与解析）
          if (!u || u.status === "archived") return [];
          return [{ unitId: u.id, unitName: u.name, positionId: p.id, positionName: p.name }];
        });

  return ok({
    resolved: r.ok,
    ...(r.ok ? { engineName: r.engineName, appointmentId: r.appointmentId,
      unitId: r.unitId, positionId: r.positionId, via: r.via } : { reason: r.reason, message: r.message }),
    candidates,
    orgRevision: ext.revision,
    turn,
  });
}

/** GET：把「当前所有岗位的在任者」列一遍，供界面在核对阶段预览收件人。 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  const dir = await loadFiles(getDb(), id, ["world.json"]);
  const raw = dir["world.json"];
  if (!raw) return fail(1, "该存档还没有 world.json", 404);
  const world = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
  const ext = readOrgExt(world);
  if (!ext) return fail(3, "该存档尚未启用组织扩展", 200);
  const turn = Number(world["turn"] ?? 0);

  // 每个岗位一条：在任者 / 出缺 / 歧义，全部用同一个解析器（界面与派单不会两套口径）
  const rows = ext.positions.map((p) => {
    const unit = ext.units.find((u) => u.id === p.unitId);
    const r = resolveHolder(ext, { unitId: p.unitId, positionId: p.id, role: "host" }, turn);
    return {
      unitId: p.unitId,
      unitName: unit?.name ?? null,
      unitStatus: unit?.status ?? null,
      positionId: p.id,
      positionName: p.name,
      head: p.head === true,
      state: r.ok ? "held" : r.reason,
      holder: r.ok ? r.engineName : null,
      appointmentId: r.ok ? r.appointmentId : null,
      message: r.ok ? null : r.message,
    };
  });
  return ok({ turn, orgRevision: ext.revision, positions: rows });
}
