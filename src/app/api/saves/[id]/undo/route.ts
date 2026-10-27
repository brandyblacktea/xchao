import { getSave } from "@/engine-client/saves";
import { IdempotencyPending, runInSave, withIdempotency } from "@/engine-client/run";
import { apiUser, fail, idempotencyKey, ok } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/saves/:id/undo：收回成命。
 *
 * 撤销走引擎自己的 `undo`（它从 `backups/` 里回退，那是整目录快照的一部分），
 * 不在 Node 层另建一套回滚逻辑——两套真相迟早对不上。
 *
 * `force` 只有管理员能带：自动推进开着时，最近一步是空旬的话引擎会以 3 拒办
 * （「天时已过，空旬不可收回」），`--force` 才连空旬一并撤回（SPEC §7.2）。
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  const key = idempotencyKey(request);
  if (!key) return fail(2, "写接口必须带 Idempotency-Key", 400);

  let body: { force?: boolean } = {};
  try {
    body = (await request.json().catch(() => ({}))) as { force?: boolean };
  } catch {
    body = {};
  }

  const argv = body.force && auth.user.role === "admin" ? ["undo", "--force"] : ["undo"];

  try {
    const { replayed, value } = await withIdempotency(key, auth.user.id, async () => {
      const out = await runInSave({ saveId: id, argv, kind: "admin" });
      return {
        code: out.code,
        stdout: out.stdout,
        stderr: out.stderr,
        version: out.version,
        persisted: out.persisted,
        ms: out.ms,
      };
    });

    const payload = { ...value, replayed };
    if (value.code === 0) return ok(payload, 0);
    return fail(value.code, (value.stdout || value.stderr).trim().split("\n")[0] ?? "", 200);
  } catch (err) {
    if (err instanceof IdempotencyPending) return fail(3, err.message, 409);
    return fail(1, err instanceof Error ? err.message : String(err));
  }
}
