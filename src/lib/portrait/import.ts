/**
 * 存档导入的**事务内核**（审阅 R17-4）。
 *
 * 关键纪律：正式建档（`save`）、世界字节（`save_file`/`world_state`）、图片字节、
 * 立绘元数据与“导入完成”回执必须在**同一个事务**里提交。任何一步失败都整体回滚，
 * 不留下半档；并发 commit 由调用方的批次行锁串行化。
 *
 * 本文件不调用 `getDb()`：调用方把事务传进来。这样 PGlite 单连接不会自锁，
 * 也不会出现“建档在事务外、回执在事务内”的裂缝。
 */

import { eq } from "drizzle-orm";

import { getDb, type Db } from "@/db";
import { save } from "@/db/schema";
import { writeDir, type Tx } from "@/engine-client/dir";
import { isArchive, importArchiveInTx } from "@/lib/portrait/archive";

export interface ImportBytesResult {
  id: string;
  name: string;
  turn: number;
  portraits: number;
  unmapped: { key: string; engineName: string | null; outfit: string }[];
  format: "archive" | "world";
  warnings?: string[];
}

export interface ImportBytesInput {
  userId: string;
  name: string;
  bytes: Buffer;
  rulesVersion: string;
}

/** 在调用方事务内导入一份 world.json 或 archive-v1。 */
export async function importBytesInTx(tx: Tx, input: ImportBytesInput): Promise<ImportBytesResult> {
  const parsed = JSON.parse(input.bytes.toString("utf8")) as unknown;

  if (isArchive(parsed)) {
    const result = await importArchiveInTx(tx, input.userId, input.name, input.bytes, input.rulesVersion);
    return {
      ...result,
      format: "archive",
      warnings: result.warnings ?? [],
    };
  }

  const world = parsed as Record<string, unknown>;
  if (typeof world.turn !== "number") {
    throw new Error("world.json 缺少 turn 字段，不像是存档");
  }

  const [row] = await tx
    .insert(save)
    .values({ userId: input.userId, name: input.name, rulesVersion: input.rulesVersion })
    .returning();
  if (!row) throw new Error("建档失败：save 表没有返回行");

  await writeDir(tx, row.id, { "world.json": input.bytes });
  await tx.update(save).set({ version: 1, lastKind: "import" }).where(eq(save.id, row.id));

  return {
    id: row.id,
    name: input.name,
    turn: world.turn,
    portraits: 0,
    unmapped: [],
    format: "world",
    warnings: [],
  };
}

/** 一次性导入（小档/旧 JSON）：自己开一个事务，内部仍走同一事务内核。 */
export async function importBytesOnce(input: ImportBytesInput, db: Db = getDb()): Promise<ImportBytesResult> {
  return db.transaction((tx) => importBytesInTx(tx, input));
}
