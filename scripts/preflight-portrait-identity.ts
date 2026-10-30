/**
 * 0008 迁移的只读预演：找出“同一人物同一标签组合”的既有重复行、以及旧 0008
 * 已经错标成 duplicate 的可恢复行。
 *
 * 用法：
 *   DATABASE_URL=postgres://…/xchao_t02_xxx npx tsx scripts/preflight-portrait-identity.ts [--json]
 *
 * 只 SELECT，不建表、不写 portrait/save_file、不改迁移状态。退出码：
 *   0 = 无需重算（迁移/重算不会改变任何行）；2 = 有需要重算的行（报告已打印）；1 = 运行错误。
 *
 * 判据与 0008 完全一致：
 * - 库还停在 0008 之前：能按当前 world.org_ext 映射到稳定 ID 就映射，映射不上保留
 *   character_key（与 0008 回填表达式相同）；
 * - 库已跑过 0008：按库里已回填的 character_id 分组（重算不会重新解析身份）；
 * - 保留行排序：比例合法（core.ts:isPortraitRatio，2% 相对容差、边界含等号）
 *   → 手动选中 → 选中 → created_at 最早 → id；
 * - “旧错标行将恢复”：当前 status=duplicate 但按新判据应保留为 active 的行，
 *   单独列在 restores 里。迁移/修复不删任何行、不动任何 save_file 字节。
 */

import postgres from "postgres";

import { isPortraitRatio } from "../src/lib/portrait/core";
import {
  PORTRAIT_IDENTITY_PRE_MIGRATION_SELECT,
  PORTRAIT_IDENTITY_SELECT,
  describePortraitIdentityChange,
  mapPortraitIdentityRows,
  planPortraitIdentity,
  planPortraitIdentityReport,
  type PortraitIdentityDbRow,
  type PortraitIdentityRowPlan,
} from "./repair-portrait-identity-lib";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("错误：未设置 DATABASE_URL。只读预演需要连接串（本脚本不打印连接串）。");
  process.exit(1);
}

const sql = postgres(url, { max: 1, prepare: false });

function describeRow(planned: PortraitIdentityRowPlan): string {
  const row = planned.row;
  const size = `${row.width}×${row.height}`;
  const ratio = planned.ratioOk ? "2:3合规" : "比例不合规";
  const selection = row.selected ? ` selected(${row.source})` : "";
  return `${row.id} ${row.path} (${size} ${ratio}${selection})`;
}

try {
  const hasColumn = async (column: string): Promise<boolean> =>
    (await sql<{ exists: boolean }[]>`
      SELECT exists(
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'portrait' AND column_name = ${column}
      ) AS exists
    `)[0]?.exists === true;

  const hasCharacterId = await hasColumn("character_id");
  const hasStatus = await hasColumn("status");
  const hasDuplicateOf = await hasColumn("duplicate_of");
  const postMigration = hasCharacterId && hasStatus && hasDuplicateOf;

  const mode = postMigration ? "post-migration" : "pre-migration";
  const dbRows = postMigration
    ? await sql.unsafe<PortraitIdentityDbRow[]>(PORTRAIT_IDENTITY_SELECT)
    : await sql.unsafe<PortraitIdentityDbRow[]>(PORTRAIT_IDENTITY_PRE_MIGRATION_SELECT);
  const plan = planPortraitIdentity(mapPortraitIdentityRows(dbRows), { mode });

  // 比例判据只来自 core.ts（本文件不另写 2/3 或 0.02）；这里逐行核对预演结果，
  // 防止以后有人在 lib 里另造一套判据而预演看起来还正常。
  const ratioDrift = plan.groups
    .flatMap((group) => group.rows)
    .filter((planned) => planned.ratioOk !== isPortraitRatio(planned.row));
  if (ratioDrift.length > 0) {
    throw new Error(`比例判据自检失败：${ratioDrift.length} 行与 core.isPortraitRatio 不一致`);
  }

  const report = {
    generatedAt: new Date().toISOString(),
    mode,
    ...planPortraitIdentityReport(plan),
  };

  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const dbState = postMigration ? "已跑过 0008" : "未跑过 0008（停在 0007）";
    console.log(`0008 预演（库状态：${dbState}）：扫描 ${plan.totalRows} 行，${plan.duplicateGroups} 组同组合多行`);
    console.log(
      `需要重算：${plan.groups.length} 组 / ${plan.changeRows} 行（恢复 active ${plan.restoreRows} 行，`
      + `标 duplicate ${plan.demoteRows} 行，选择转移 ${plan.selectionMoves} 组）`,
    );
    for (const group of plan.groups) {
      console.log(`\n[${group.saveId}] ${group.characterId} / ${group.labels.outfit}|${group.labels.expression}|${group.labels.state}`);
      console.log(`  保留 ${describeRow(group.canonical)}`);
      for (const change of group.canonical.changes) console.log(`    保留行 ${describePortraitIdentityChange(change)}`);
      for (const planned of group.rows) {
        if (planned.row.id === group.canonical.row.id) continue;
        const label = planned.willRestore ? "恢复为 active" : planned.willMarkDuplicate ? "标记 duplicate" : "保持 duplicate";
        console.log(`  ${label} ${describeRow(planned)}`);
        for (const change of planned.changes) console.log(`    ${describePortraitIdentityChange(change)}`);
      }
      console.log(`  ${group.canonical.targetSelected
        ? `选择 -> ${group.canonical.row.id}${group.selectionTransferred ? "（从旧行转移）" : "（保持）"}`
        : "无选中，保持未选中"}`);
    }
    if (plan.restoreRows > 0) {
      console.log(
        `\n旧 0008 错标/待恢复行：${plan.restoreRows} 行将在迁移/重算后变回 active`
        + "（不删任何行、不动任何 save_file 字节）。",
      );
    }
    if (plan.groups.length === 0) console.log("0008 预演：无需重算。");
  }
  process.exitCode = plan.groups.length > 0 ? 2 : 0;
} catch (err) {
  console.error("0008 预演失败：", err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  await sql.end();
}
