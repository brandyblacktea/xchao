#!/usr/bin/env tsx
/**
 * 造一份「旧档」验收存档：新局 + 把引擎的默认名册落进存档 + 自动推进开到初值。
 *
 * 为什么需要它：`init` 造出来的新局名册是**空的**（引擎 INIT 里没有 `roster` 键），
 * 用它验不出「贵妃兼任」「同名岗位跨部门」。走引擎自己的 `roster init`
 * 而不是在脚本里抄一份名册——那份名册是规则数据，抄了就有两个源。
 *
 * `--harem` 额外把**贵妃兼任**的状态直接种进 `org_ext`（后宫·贵妃 + 总会·总裁
 * 两条任职，主职仍按旧投影指向总会）。这不是伪造功能：组织扩展就是存档里的 JSON，
 * 这里只是把「早已存在的兼任」写成它应有的样子，省去在验收里先造组织。
 *
 * **只写本机测试库**：连接串不是本机就拒绝（与 `check-postgres-concurrency.ts` 同一条纪律）。
 *
 *   DATABASE_URL=postgres://xchao:xchao@127.0.0.1:5432/xchao_p1b2 \
 *     npx tsx scripts/seed-legacy-save.ts "P1b2 旧档" --harem
 */
import { eq } from "drizzle-orm";

import { getDb } from "../src/db";
import { save } from "../src/db/schema";
import { loadDir, writeDir } from "../src/engine-client/dir";
import { runInSave } from "../src/engine-client/run";
import { createSave } from "../src/engine-client/saves";
import { DEFAULT_USER_ID } from "../src/auth/user";
import { seedOrgExt } from "../src/lib/org/seed";
import { projectToLegacyRoster } from "../src/lib/org/projection";
import { ORG_SCHEMA_VERSION, type OrgExt } from "../src/lib/org/schema";

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL ?? "";
  if (!url) throw new Error("须给 DATABASE_URL（本机独立库）");
  const host = new URL(url).hostname;
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) {
    throw new Error("拒绝对非本机数据库写验收存档");
  }

  const args = process.argv.slice(2);
  const harem = args.includes("--harem");
  const name = args.find((a) => !a.startsWith("--")) ?? "P1b2 旧档";
  const created = await createSave(DEFAULT_USER_ID, { name });

  // 名册入档（引擎 `zonghui.py:roster init`，含 org/fen/since）
  const roster = await runInSave({ saveId: created.id, argv: ["roster", "init", "--by", "验收：旧档导入"], kind: "admin" });
  if (roster.code !== 0) throw new Error(`名册入档失败：${roster.stdout}${roster.stderr}`);

  // 自动推进开（写 auto 段初值，事件路由表随 `new_auto()` 一起进来）
  const auto = await runInSave({ saveId: created.id, argv: ["auto", "on", "--by", "验收：旧档导入"], kind: "admin" });
  if (auto.code !== 0) throw new Error(`自动推进开失败：${auto.stdout}${auto.stderr}`);

  const db = getDb();
  await db.transaction(async (tx) => {
    const dir = await loadDir(tx, created.id);
    const world = JSON.parse(dir["world.json"]!.toString("utf8")) as Record<string, any>;
    delete world["abm"]; // 验收不需要 npz，也免得拉 numpy

    if (harem) {
      const rows = (world["roster"] as { name: string; post: string; org: string; fac?: string; fen?: string; since?: number }[])
        .map((r) => ({ ...r }));
      // 苏婉诗另兼后宫·贵妃（旧档里这只是展示身份，这里把它写成真实任职）
      const su = rows.find((r) => r.name === "苏婉诗");
      if (su) rows.push({ name: "苏婉诗", post: "贵妃", org: "后宫", fac: su.fac, fen: "贵妃", since: 0 });

      const seeded = seedOrgExt(created.id, rows);
      const ext: OrgExt = { ...seeded.ext, revision: 1, enabledAtTurn: 0 };
      // 主职显式指定为旧投影那个（总会·总裁），两条在任 → 必须指定，否则投影会报待办
      const suChar = ext.characters.find((c) => c.engineName === "苏婉诗")!;
      const suAppts = ext.appointments.filter((a) => a.characterId === suChar.id);
      const fundPos = ext.positions.find((p) => p.name === "贵妃·总会")!;
      for (const a of suAppts) a.primary = a.positionId === fundPos.id;
      ext.legacyBindings = ext.legacyBindings.map((b) =>
        b.characterId === suChar.id ? { ...b, primaryAppointmentId: suAppts.find((a) => a.primary)!.id } : b,
      );
      world["org_ext"] = ext;
      const facets = new Map(rows.map((r) => [r.name, r.fac ?? ""]));
      const projection = projectToLegacyRoster(ext, Number(world["turn"] ?? 0), (n) => facets.get(n));
      if (projection.pending.length > 0) {
        throw new Error(`种兼任后投影仍有待办：${projection.pending.map((p) => p.engineName).join("、")}`);
      }
      void ORG_SCHEMA_VERSION;
    }

    await writeDir(tx, created.id, { ...dir, "world.json": Buffer.from(JSON.stringify(world), "utf8") });
  });
  // 版本回到 1，方便验收从干净状态开始
  await db.update(save).set({ version: 1 }).where(eq(save.id, created.id));

  const dir = await loadDir(db, created.id);
  const world = JSON.parse(dir["world.json"]!.toString("utf8")) as Record<string, any>;
  console.log(
    JSON.stringify({
      id: created.id,
      name,
      roster: (world["roster"] as unknown[] | undefined)?.length ?? 0,
      auto: Boolean(world["auto"]),
      active: (world["active"] as unknown[] | undefined)?.length ?? 0,
      orgExt: Boolean(world["org_ext"]) ? world["org_ext"].appointments.length : 0,
    }),
  );
  // postgres.js 的连接池会让进程挂着，显式退出
  process.exit(0);
}

void main();
