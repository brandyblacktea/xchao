import { getDb } from "@/db";
import { loadFiles } from "@/engine-client/dir";
import { getSave } from "@/engine-client/saves";
import { apiUser, fail, ok } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/saves/:id/state：国势（等价 `sim.py status`，但**不跑引擎、不推进**）。
 *
 * 直接读库里的 `world.json` 原文解析。要跟 `status` 的排版一字不差，那是 W3 的事；
 * 这里给的是结构化字段，够仪表盘用。
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  const dir = await loadFiles(getDb(), id, ["world.json"]);
  const raw = dir["world.json"];
  if (!raw) return fail(1, "该存档还没有 world.json", 404);

  const w = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
  return ok({
    turn: w.turn,
    date: w.date,
    tc: w.tc,
    nt: w.nt,
    grain: w.grain,
    minxin: w.minxin,
    beilu: w.beilu,
    wokou: w.wokou,
    dang: w.dang,
    prov: w.prov,
    army: w.army,
    fac: w.fac,
    loy: w.loy,
    active: w.active,
    flags: w.flags,
    auto: w.auto ?? null,
    version: row.version,
  });
}
