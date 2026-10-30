import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { describe, expect, it } from "vitest";

import { DEFAULT_USER_ID } from "../src/auth/user";
import { seedDefaultUser } from "../src/db/bootstrap";

/**
 * 建库自举：迁移跑完之后，库里必须有默认用户那一行。
 *
 * 起因是真实事故（2026-10-28）：`scripts/db-local.ts` 一直种了这一行，
 * 线上 `vercel-build` 跑的 `scripts/db-migrate.ts` 没有。于是本地怎么试都好，
 * 线上从部署第一天起就缺——只是 W0／W1 没有任何路径会写 `save`，一直没发作；
 * W3 的「新开一朝」上线当天就炸成
 * `23503 insert or update on table "save" violates foreign key constraint`。
 *
 * 这类缺陷的形状是「本地与线上走了两条不同的建库路径」，光看 diff 看不出来，
 * 所以这里直接拿一个全新的库验行为：先证明只迁移确实不够（否则这条测试没意义），
 * 再证明 `seedDefaultUser` 补齐之后「开一朝」那条插入能过。
 */

async function freshDb() {
  const client = new PGlite(); // 内存库，每条用例各开一个
  const db = drizzle(client);
  await migrate(db, { migrationsFolder: "drizzle" });
  return { client, db };
}

async function countUsers(db: Awaited<ReturnType<typeof freshDb>>["db"]) {
  const r = await db.execute<{ n: string }>(sql`select count(*)::text as n from app_user`);
  return Number(r.rows[0]?.n ?? "0");
}

/** 「新开一朝」实际落的那一行（src/engine-client/saves.ts:createSave）。 */
async function insertSave(db: Awaited<ReturnType<typeof freshDb>>["db"]) {
  await db.execute(sql`
    insert into save (user_id, name, rules_version)
    values (${DEFAULT_USER_ID}::uuid, '试', 'dev')
  `);
}

describe("建库自举", { timeout: 30000 }, () => {
  it("只跑迁移时库里没有用户——所以种用户这一步不能省", async () => {
    const { client, db } = await freshDb();
    try {
      expect(await countUsers(db)).toBe(0);
    } finally {
      await client.close();
    }
  });

  it("没有默认用户时，开一朝会以外键违反失败", async () => {
    const { client, db } = await freshDb();
    try {
      // Drizzle 把底层错误包了一层，外层 message 只有「Failed query: …」——
      // 线上报出来的就是这一句，真正的 23503 在 cause 里。所以断言要往里看一层。
      const err = await insertSave(db).then(
        () => null,
        (e: unknown) => e as { cause?: { code?: string; message?: string } },
      );
      expect(err).not.toBeNull();
      expect(err?.cause?.code).toBe("23503");
      expect(err?.cause?.message ?? "").toMatch(/foreign key constraint/i);
    } finally {
      await client.close();
    }
  });

  it("种上默认用户之后，开一朝能落档", async () => {
    const { client, db } = await freshDb();
    try {
      await seedDefaultUser(db);
      expect(await countUsers(db)).toBe(1);
      await expect(insertSave(db)).resolves.not.toThrow();
    } finally {
      await client.close();
    }
  });

  it("种用户是幂等的——每次部署都会跑一遍", async () => {
    const { client, db } = await freshDb();
    try {
      await seedDefaultUser(db);
      await seedDefaultUser(db);
      await seedDefaultUser(db);
      expect(await countUsers(db)).toBe(1);
    } finally {
      await client.close();
    }
  });
});
