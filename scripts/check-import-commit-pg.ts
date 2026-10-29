/**
 * 真实 PostgreSQL 上的 R17-4 一次性提交验收（不属于默认测试计数）。
 *
 * 用法：
 *   DATABASE_URL=postgres://…/xchao_t02_xxx npx tsx scripts/check-import-commit-pg.ts
 *
 * 验证：并发 commit 只建一档、响应丢失重试同一结果、缺片/坏片/取消不建档。
 * 连接串只从环境变量读取，不打印；测试数据用唯一前缀，结束后按 user 级联清理。
 */

import { and, eq } from "drizzle-orm";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";

import * as schema from "../src/db/schema";
import { appUser, save } from "../src/db/schema";
import { sha256 } from "../src/engine-client/dir";
import {
  ChunkError,
  appendChunk,
  beginImport,
  cancelImport,
  commitImport,
  getImportStatus,
} from "../src/lib/portrait/chunks";
import { importBytesInTx } from "../src/lib/portrait/import";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("SKIP: 未设置 DATABASE_URL（请指向 127.0.0.1:55472 的隔离库）");
  process.exit(2);
}

const sql = postgres(url, { max: 8, prepare: false });
const db = drizzle(sql, { schema });
const tag = `r17-4-${Date.now()}`;
let failures = 0;

function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) {
    console.log(`PASS ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL ${name}`, detail ?? "");
  }
}

async function makeBatch(name: string, parts: Buffer[]) {
  const bytes = Buffer.concat(parts);
  const begin = await beginImport(
    owner,
    parts.length,
    name,
    {
      totalBytes: bytes.length,
      archiveSha256: sha256(bytes),
      chunkHashes: parts.map((p) => sha256(p)),
    },
    db,
  );
  for (let i = 0; i < parts.length; i += 1) {
    await appendChunk(owner, begin.importId, i, parts[i]!, sha256(parts[i]!), db);
  }
  return { importId: begin.importId, bytes };
}

const ownerId = crypto.randomUUID();
let owner = ownerId;

try {
  await migrate(db, { migrationsFolder: "drizzle" });
  await db.insert(appUser).values({ id: ownerId, email: `${tag}@test.invalid` });
  owner = ownerId;

  const world = Buffer.from(JSON.stringify({ turn: 1, date: "测", roster: [], org_ext: null }));
  const parts = [world.subarray(0, 7), world.subarray(7, 15), world.subarray(15)];

  // 1) 并发 commit：只建一档，两个响应同一 saveId
  {
    const { importId } = await makeBatch(`${tag}-并发`, parts);
    const results = await Promise.all([
      commitImport(owner, importId, "test", db),
      commitImport(owner, importId, "test", db),
    ]);
    const rows = await db.select().from(save).where(and(eq(save.userId, owner), eq(save.name, `${tag}-并发`)));
    check("并发 commit 只建一档", rows.length === 1, rows.length);
    check("并发两个响应同一 saveId", results[0]!.id === results[1]!.id, results.map((r) => r.id));
    check("一个 replayed=false，一个 true", results.filter((r) => r.replayed).length === 1, results.map((r) => r.replayed));
  }

  // 2) 响应丢失后重试：同一结果，不新建
  {
    const { importId } = await makeBatch(`${tag}-重试`, parts);
    const first = await commitImport(owner, importId, "test", db);
    const second = await commitImport(owner, importId, "test", db);
    const rows = await db.select().from(save).where(and(eq(save.userId, owner), eq(save.name, `${tag}-重试`)));
    check("重试返回同一 saveId", first.id === second.id, [first.id, second.id]);
    check("重试 replayed=true", second.replayed === true, second.replayed);
    check("重试不新建", rows.length === 1, rows.length);
    const status = await getImportStatus(owner, importId, db);
    check("status=committed", status.status === "committed", status.status);
    check("status 带 committed 回执", status.committed?.id === first.id, status.committed?.id);
  }

  // 3) 缺片 commit：400，不建档
  {
    const bytes = Buffer.concat(parts);
    const begin = await beginImport(owner, 3, `${tag}-缺片`, {
      totalBytes: bytes.length,
      archiveSha256: sha256(bytes),
      chunkHashes: parts.map((p) => sha256(p)),
    }, db);
    await appendChunk(owner, begin.importId, 0, parts[0]!, sha256(parts[0]!), db);
    let code = 0;
    try {
      await commitImport(owner, begin.importId, "test", db);
    } catch (err) {
      code = err instanceof ChunkError ? err.httpStatus : 500;
    }
    const rows = await db.select().from(save).where(and(eq(save.userId, owner), eq(save.name, `${tag}-缺片`)));
    check("缺片 commit 被拒", code === 400, code);
    check("缺片不建档", rows.length === 0, rows.length);
  }

  // 4) 坏片：hash 不符拒绝写入
  {
    const begin = await beginImport(owner, 1, `${tag}-坏片`, {}, db);
    let code = 0;
    try {
      await appendChunk(owner, begin.importId, 0, Buffer.from("abc"), "0".repeat(64), db);
    } catch (err) {
      code = err instanceof ChunkError ? err.httpStatus : 500;
    }
    check("坏片被拒", code === 400, code);
  }

  // 5) 事务内抛错（模拟进程中断/写失败）：回滚，不留下半档
  {
    let threw = false;
    try {
      await db.transaction(async (tx) => {
        await importBytesInTx(tx, {
          userId: owner,
          name: `${tag}-中断`,
          bytes: parts.length === 1 ? parts[0]! : Buffer.concat(parts),
          rulesVersion: "test",
        });
        throw new Error("模拟事务中断");
      });
    } catch {
      threw = true;
    }
    const rows = await db.select().from(save).where(and(eq(save.userId, owner), eq(save.name, `${tag}-中断`)));
    check("事务中断抛出", threw, threw);
    check("事务中断不留下半档", rows.length === 0, rows.length);
  }

  // 6) 取消：不建档，commit 410
  {
    const { importId } = await makeBatch(`${tag}-取消`, parts);
    const cancelled = await cancelImport(owner, importId, db);
    check("取消状态", cancelled.status === "cancelled", cancelled.status);
    let code = 0;
    try {
      await commitImport(owner, importId, "test", db);
    } catch (err) {
      code = err instanceof ChunkError ? err.httpStatus : 500;
    }
    const rows = await db.select().from(save).where(and(eq(save.userId, owner), eq(save.name, `${tag}-取消`)));
    check("取消后 commit 410", code === 410, code);
    check("取消不建档", rows.length === 0, rows.length);
  }
} finally {
  await sql`delete from app_user where id = ${ownerId}`.catch(() => undefined);
  await sql.end();
}

if (failures > 0) {
  console.error(`FAIL ${failures} 项`);
  process.exit(1);
}
console.log("PASS R17-4 真实 PG 一次性提交检查");
