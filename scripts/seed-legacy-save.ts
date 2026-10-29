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
 * `--twins` 额外种两个**同名岗位分属不同组织**的 fixture（钦天监·监正 / 詹事府·监正，
 * 各有人）。工单 §7 明确允许用构造数据验解析：
 *
 *   > 钦天监/监正另可用明确标注的构造事件测试解析；只验证一个引擎从不产生的
 *   > 「天象」字符串不足以证明实际投递接通。
 *
 * 所以构造的是**组织数据**（证明同名不串人），事件仍必须是引擎真产的（见
 * `tests/org-dispatch.integration.test.ts` 与 `scripts/acceptance-p1b2.ts`）。
 *
 * `--seed N` 换掉存档种子。界面不给骰点（客户端提交骰点是明确禁止的），
 * 所以想演示「判定成行」那条路，只能让存档自己的种子掷出成——
 * 这不是作弊，是让同一份确定性规则在演示档上走到另一档。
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
  const twins = args.includes("--twins");
  const seedIdx = args.indexOf("--seed");
  const seedArg = seedIdx >= 0 ? args[seedIdx + 1] : undefined;
  const name = args.find((a, i) => !a.startsWith("--") && (i === 0 || args[i - 1] !== "--seed")) ?? "P1b2 旧档";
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
    if (seedArg) world["seed"] = seedArg;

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

    // 同名岗位跨组织 fixture：两个组织、各一个「监正」，各有人。
    // 这两个人和这两个组织**只进 org_ext，不进旧名册**——旧名册是引擎的，
    // 这里验的是派单解析（组织 ID → 岗位 ID → 任职者），不是旧投影的完整性。
    if (twins) {
      const base = (world["org_ext"] as OrgExt | undefined) ?? { ...seedOrgExt(created.id, []).ext };
      const ext: OrgExt = JSON.parse(JSON.stringify(base)) as OrgExt;
      ext.revision = Math.max(1, ext.revision);
      ext.enabledAtTurn ??= 0;

      const mkUnit = (id: string, unitName: string) =>
        ext.units.some((u) => u.id === id) ? null : ext.units.push({ id, name: unitName, parentId: null, kind: "custom", status: "active" });
      mkUnit("u_qtj_fix", "钦天监");
      mkUnit("u_zh_fix", "詹事府");

      const mkPos = (id: string, unitId: string, posName: string) => {
        if (!ext.positions.some((p) => p.id === id)) {
          ext.positions.push({ id, unitId, name: posName, maxHolders: 1, head: true, powerIds: [] });
        }
      };
      mkPos("p_qtj_jz", "u_qtj_fix", "监正");
      mkPos("p_zh_jz", "u_zh_fix", "监正");

      const mkChar = (id: string, engineName: string) => {
        if (!ext.characters.some((c) => c.id === id)) ext.characters.push({ id, engineName, status: "active" });
      };
      mkChar("c_yuan_fix", "袁守拙");
      mkChar("c_shao_fix", "邵元节");

      const mkAppt = (id: string, characterId: string, positionId: string) => {
        if (!ext.appointments.some((a) => a.id === id)) {
          ext.appointments.push({ id, characterId, positionId, startTurn: 0, endTurn: null,
            primary: true, startTurnKnown: true, fen: "监正", source: "manual", status: "active" });
        }
      };
      mkAppt("a_yuan_fix", "c_yuan_fix", "p_qtj_jz");
      mkAppt("a_shao_fix", "c_shao_fix", "p_zh_jz");

      world["org_ext"] = ext;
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
