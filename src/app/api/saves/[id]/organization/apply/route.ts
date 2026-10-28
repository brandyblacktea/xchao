import { fetchEngineMeta } from "@/ai/meta";
import { getDb } from "@/db";
import { loadDir } from "@/engine-client/dir";
import { getSave } from "@/engine-client/saves";
import { IdempotencyPending, withIdempotency } from "@/engine-client/run";
import { ChangeRejected, VersionConflict, applyEnable } from "@/lib/org/changes/enable";
import { classifyBatch, classifyOp, type ChangeOp } from "@/lib/org/changes/classify";
import { save as saveTable } from "@/db/schema";
import { writeDir } from "@/engine-client/dir";
import { and, eq, sql } from "drizzle-orm";
import { apiUser, fail, idempotencyKey, ok } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/saves/:id/organization/apply —— 正式应用方案（P1b-2 工单 §4、§8）。
 *
 * 顺序照工单 §5：
 * **归属与版本校验 → 差异/职权与交接校验 → 既有规则判定 → 保存组织扩展/兼容投影/起居注/快照**。
 *
 * 关键纪律：
 * - `expectedSaveVersion` 与 `expectedOrgRevision` **都**校验（工单 §8）；
 * - 整个写入在**一个事务**里，失败不留半份（工单 §8 末条）；
 * - `Idempotency-Key` 同键同载荷返回原结果（含封驳结果），同键异载荷拒绝。
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  const key = idempotencyKey(request);
  if (!key) return fail(2, "写接口必须带 Idempotency-Key", 400);

  let body: { ops?: unknown; expectedSaveVersion?: unknown; expectedOrgRevision?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(2, "请求体不是合法 JSON", 400);
  }
  if (!Array.isArray(body.ops)) return fail(2, "ops 必须是数组", 400);
  if (typeof body.expectedSaveVersion !== "number") {
    return fail(2, "须给 expectedSaveVersion（防止基于过期方案执行）", 400);
  }
  const expectedOrgRevision =
    body.expectedOrgRevision === null || body.expectedOrgRevision === undefined
      ? null
      : Number(body.expectedOrgRevision);

  const ops: ChangeOp[] = [];
  for (const raw of body.ops) {
    if (!raw || typeof raw !== "object" || typeof (raw as { op?: unknown }).op !== "string") {
      return fail(2, "每条操作必须是带 op 字符串的对象", 400);
    }
    try {
      classifyOp(raw as ChangeOp);
    } catch (err) {
      return fail(2, err instanceof Error ? err.message : String(err), 400);
    }
    ops.push(raw as ChangeOp);
  }

  const batch = classifyBatch(ops);
  if (batch.blocked) {
    // 未定规则的操作不能执行（工单 §4、§5 末行）
    const names = batch.ops.filter((c) => c.cls === "structural-undefined").map((c) => c.op.op);
    return fail(3, `含尚无明确规则的操作（${names.join("、")}），只能保存草稿`, 400);
  }

  // 本期只实现「首次技术启用」这一条可执行路径。其余正式变更（实质职权变更、
  // 换岗位）要接 Python 判定，属本次 PR 后续提交；未接通前明确拒绝，不静默当成成功。
  const enableOps = ops.filter((o) => o.op === "enable-org-ext");
  const others = ops.filter((o) => o.op !== "enable-org-ext");
  if (enableOps.length === 0) {
    return fail(4, "本期已接通的可执行操作只有「首次技术启用」；其余正式变更仍在实现中", 400);
  }
  if (others.length > 0) {
    return fail(4, "「首次技术启用」不能与其他变更同批——启用只保全旧语义，新增变更须另列差异", 400);
  }

  try {
    const { replayed, value } = await withIdempotency(key, auth.user.id, async () => {
      const d = getDb();
      return d.transaction(async (tx) => {
        // 行锁 + 版本校验（与 runInSave 同口径）
        const [current] = await tx
          .select()
          .from(saveTable)
          .where(and(eq(saveTable.id, id), eq(saveTable.userId, auth.user.id)))
          .for("update")
          .limit(1);
        if (!current) throw new ChangeRejected("存档不存在");

        const files = await loadDir(tx, id);
        const rawWorld = files["world.json"];
        if (!rawWorld) throw new ChangeRejected("该存档还没有 world.json");
        const world = JSON.parse(rawWorld.toString("utf8")) as Record<string, any>;

        const meta = await fetchEngineMeta();
        const facets = new Map<string, string>(Object.entries(meta.rosterFacs ?? {}));
        for (const r of (world["roster"] as { name: string; fac?: string }[] | undefined) ?? []) {
          if (r.fac) facets.set(r.name, r.fac);
        }

        const applied = applyEnable(
          world,
          id,
          current.version,
          body.expectedSaveVersion as number,
          expectedOrgRevision,
          (n) => facets.get(n),
        );

        // 扩展 + 兼容投影一起写（工单 §7：旧字段由统一适配器生成）
        const nextWorld = {
          ...world,
          org_ext: applied.ext,
          // 投影只覆盖 roster 的 org/post/fen/since 等字段；姓名/派系/忠好仍以既有为准
          roster: applied.roster.roster.map((r) => ({
            name: r.name,
            post: r.post,
            fac: r.fac,
            org: r.org,
            fen: r.fen,
            since: r.since,
            by: r.by,
          })),
        };

        await writeDir(tx, id, {
          ...files,
          "world.json": Buffer.from(JSON.stringify(nextWorld, null, 1), "utf8"),
        });
        await tx
          .update(saveTable)
          .set({ version: sql`${saveTable.version} + 1`, lastKind: "admin", updatedAt: sql`now()` })
          .where(eq(saveTable.id, id));

        return {
          code: 0,
          enabled: true,
          orgRevision: applied.ext.revision,
          version: current.version + 1,
          characters: applied.ext.characters.length,
          positions: applied.ext.positions.length,
          units: applied.ext.units.length,
          appointments: applied.ext.appointments.length,
          classification: applied.classification.counts,
        };
      });
    });

    return ok({ ...value, replayed });
  } catch (err) {
    if (err instanceof VersionConflict) return fail(409, err.message, 409);
    if (err instanceof ChangeRejected) return fail(3, err.message, 200);
    if (err instanceof IdempotencyPending) return fail(3, err.message, 409);
    return fail(1, err instanceof Error ? err.message : String(err));
  }
}
