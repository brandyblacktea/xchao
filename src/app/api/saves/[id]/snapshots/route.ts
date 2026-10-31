import { getDb } from "@/db";
import { listDirPaths } from "@/engine-client/dir";
import { getSave } from "@/engine-client/saves";
import { apiUser, fail, ok } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/saves/:id/snapshots：快照列表。
 *
 * 快照就是引擎自己写的 `backups/`（整目录快照的一部分），这里只是**索引**它，
 * 不另存一份副本：撤销时引擎从 `backups/` 回退，两处内容必须天然是同一份。
 *
 * 文件名格式 `world-YYYYmmddHHMMSSuuuuuu-tNNNN.json`（`sim.py:264`），
 * 按名排序即按时间先后（`Store.backups`）。
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  // 只列清单（路径 + 大小），不取备份文件内容——备份里带 ABM `.npz`，很大。
  const entries = await listDirPaths(getDb(), id);
  const items = entries.map((entry) => entry.path)
    .filter((p) => p.startsWith("backups/") && p.endsWith(".json"))
    .sort()
    .map((path) => {
      const name = path.slice("backups/".length);
      const turn = /-t(\d+)\.json$/.exec(name)?.[1];
      const stamp = /^world-(\d{14})/.exec(name)?.[1] ?? "";
      const createdAt = stamp
        ? `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:${stamp.slice(12, 14)}+08:00`
        : null;
      return {
        id: name,
        path,
        turn: turn ? Number(turn) : null,
        createdAt,
        // 自动推进开且最近一步是空旬 → 不可撤（要管理员 --force）
        undoable: !(row.autoOn && row.lastKind === "tick"),
      };
    });

  return ok({ snapshots: items, lastKind: row.lastKind, autoOn: row.autoOn, version: row.version });
}
