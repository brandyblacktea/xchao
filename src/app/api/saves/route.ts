import { desc, eq } from "drizzle-orm";

import { getDb } from "@/db";
import { save, worldState } from "@/db/schema";
import { apiUser, fail, idempotencyKey, ok, payloadFingerprint } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import { createSave } from "@/engine-client/saves";
import {
  IdempotencyConflict,
  IdempotencyPending,
  scopedIdempotencyKey,
  withIdempotencyTx,
} from "@/engine-client/run";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/saves：列存档。 */
export async function GET() {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const db = getDb();
  const rows = await db
    .select({
      id: save.id,
      name: save.name,
      version: save.version,
      updatedAt: save.updatedAt,
      turn: worldState.turn,
      date: worldState.dateLabel,
    })
    .from(save)
    .leftJoin(worldState, eq(worldState.saveId, save.id))
    .where(eq(save.userId, auth.user.id))
    .orderBy(desc(save.updatedAt));

  return ok(rows);
}

/** POST /api/saves：新开一朝（引擎跑一次 init，初始档与本地逐字节一致）。 */
export async function POST(request: Request) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const key = idempotencyKey(request);
  if (!key) return fail(2, "写接口必须带 Idempotency-Key", 400);

  let body: { name?: string; diff?: string; bal?: boolean; preset?: "none" | "daily" | "tri" };
  try {
    body = await request.json();
  } catch {
    return fail(2, "请求体不是合法 JSON", 400);
  }

  const scopedKey = scopedIdempotencyKey("save-create", auth.user.id, "global", key);
  const fp = payloadFingerprint({
    domain: "save-create",
    name: body.name ?? "新朝",
    diff: body.diff,
    bal: body.bal,
    preset: body.preset,
  });

  try {
    const { replayed, value } = await getDb().transaction(async (tx) => {
      return withIdempotencyTx(
        tx,
        scopedKey,
        auth.user.id,
        () =>
          createSave(
            auth.user.id,
            { name: body.name ?? "新朝", diff: body.diff, bal: body.bal, preset: body.preset },
            tx,
          ),
        fp,
        key,
      );
    });
    return ok({ ...value, replayed });
  } catch (err) {
    if (err instanceof IdempotencyConflict) return fail(409, err.message, 409);
    if (err instanceof IdempotencyPending) return fail(3, err.message, 409);
    return failFromError(err, { code: 1, area: "POST /api/saves" });
  }
}
