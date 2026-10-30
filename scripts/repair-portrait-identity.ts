/**
 * 已跑过旧 0008 的隔离副本：重算立绘身份冲突标记（审阅 R17-7）。
 *
 * 起因：旧 0008 的排序只认 `width * 3 = height * 2`（精确 2:3）且不查正尺寸，
 * 而应用端 `isPortraitRatio` 用 2% 相对容差。600×1000（应用判非法，manual/selected）
 * 与 600×910（容差内合法）同组时，旧迁移会把合法图标成 duplicate；正常图库只读
 * active，于是玩家看不到那张能用的图。修订后的 0008 会按统一判据重算，但**副本
 * 可能已经跑过旧 0008**，需要仓库内的明确入口，不能让人手贴 SQL。
 *
 * 用法（连接串只从环境变量读，不打印）：
 *   DATABASE_URL=postgres://…/xchao_t02_xxx npx tsx scripts/repair-portrait-identity.ts
 *   DATABASE_URL=… npx tsx scripts/repair-portrait-identity.ts --apply
 *   DATABASE_URL=… npx tsx scripts/repair-portrait-identity.ts --json
 *
 * 纪律：
 * - 默认**只读预演**：只 SELECT + 列出将发生的差异，不写库；
 * - `--apply` 在**单个事务**里执行 0008 的同一段重算 SQL（按
 *   `portrait-identity:recompute` 标记从迁移文件原文取出），失败整体回滚；
 * - 不删任何 portrait 行、不删不改任何 save_file 字节；只改
 *   status / duplicate_of / duplicate_reason / selected / source；
 * - 提交前在同一事务里复核：重算后差异必须归零、portrait 行数与 save_file
 *   行数/字节总量必须不变，否则抛错回滚；
 * - 退出码：0 = 无需重算（或 --apply 成功）；2 = 预演发现需要重算；1 = 错误。
 *   想区分“是否发生过重算”请读输出/`--json` 里的 applied 与 changeRows。
 *
 * 库还没跑过 0008 时本脚本拒绝执行并提示用正常 migrator（0008 自己会算对）。
 */

import postgres from "postgres";

import {
  PORTRAIT_IDENTITY_SELECT,
  describePortraitIdentityChange,
  loadRecomputeStatements,
  mapPortraitIdentityRows,
  planPortraitIdentity,
  planPortraitIdentityReport,
  type PortraitIdentityDbRow,
  type PortraitIdentityPlan,
  type PortraitIdentityRow,
} from "./repair-portrait-identity-lib";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("错误：未设置 DATABASE_URL（本脚本不打印连接串）。");
  process.exit(1);
}

const apply = process.argv.includes("--apply");
const jsonMode = process.argv.includes("--json");
const sql = postgres(url, { max: 1, prepare: false });

type Queryable = postgres.Sql | postgres.TransactionSql;

async function fetchRows(queryable: Queryable): Promise<PortraitIdentityRow[]> {
  return mapPortraitIdentityRows(await queryable.unsafe<PortraitIdentityDbRow[]>(PORTRAIT_IDENTITY_SELECT));
}

interface SaveFileStats {
  rows: string;
  bytes: string;
}

async function saveFileStats(queryable: Queryable): Promise<SaveFileStats> {
  const [row] = await queryable.unsafe<SaveFileStats[]>(
    `SELECT count(*)::bigint::text AS rows, coalesce(sum(length("content")), 0)::bigint::text AS bytes FROM "save_file"`,
  );
  return { rows: row?.rows ?? "0", bytes: row?.bytes ?? "0" };
}

/** 重算只许改标记/选择字段；行、路径、尺寸、身份、创建时间都不许动。 */
function assertRowsPreserved(before: PortraitIdentityRow[], after: PortraitIdentityRow[]): void {
  if (before.length !== after.length) {
    throw new Error(`重算后 portrait 行数变了（${before.length} → ${after.length}），已回滚`);
  }
  const beforeById = new Map(before.map((row) => [row.id, row]));
  for (const row of after) {
    const old = beforeById.get(row.id);
    if (!old) throw new Error(`重算后出现了重算前没有的 portrait 行 ${row.id}，已回滚`);
    const immutable: [string, unknown, unknown][] = [
      ["saveId", old.saveId, row.saveId],
      ["characterId", old.characterId, row.characterId],
      ["characterKey", old.characterKey, row.characterKey],
      ["outfit", old.outfit, row.outfit],
      ["expression", old.expression, row.expression],
      ["state", old.state, row.state],
      ["path", old.path, row.path],
      ["width", old.width, row.width],
      ["height", old.height, row.height],
      ["createdAt", old.createdAtMicros, row.createdAtMicros],
    ];
    for (const [field, expected, actual] of immutable) {
      if (expected !== actual) {
        throw new Error(`重算改了不该改的字段 ${field}（行 ${row.id}：${String(expected)} → ${String(actual)}），已回滚`);
      }
    }
  }
  if (beforeById.size !== after.length) {
    throw new Error("重算前后 portrait 行集合不一致（可能有行被删），已回滚");
  }
}

function printPlan(plan: PortraitIdentityPlan, title: string): void {
  console.log(`${title}：扫描 ${plan.totalRows} 行，${plan.duplicateGroups} 组同组合多行`);
  console.log(
    `需要重算：${plan.groups.length} 组 / ${plan.changeRows} 行（恢复 active ${plan.restoreRows} 行，`
    + `标 duplicate ${plan.demoteRows} 行，选择转移 ${plan.selectionMoves} 组）`,
  );
  for (const group of plan.groups) {
    console.log(`\n[${group.saveId}] ${group.characterId} / ${group.labels.outfit}|${group.labels.expression}|${group.labels.state}`);
    const canonical = group.canonical.row;
    console.log(
      `  保留 ${canonical.id} ${canonical.path} (${canonical.width}×${canonical.height}`
      + `${group.canonical.ratioOk ? " 2:3合规" : " 比例不合规"})`,
    );
    for (const change of group.canonical.changes) console.log(`    保留行 ${describePortraitIdentityChange(change)}`);
    for (const planned of group.rows) {
      if (planned.row.id === canonical.id) continue;
      const label = planned.willRestore ? "恢复为 active" : planned.willMarkDuplicate ? "标记 duplicate" : "保持 duplicate";
      console.log(
        `  ${label} ${planned.row.id} ${planned.row.path} `
        + `(${planned.row.width}×${planned.row.height}${planned.ratioOk ? " 2:3合规" : " 比例不合规"})`,
      );
      for (const change of planned.changes) console.log(`    ${describePortraitIdentityChange(change)}`);
    }
  }
  if (plan.restoreRows > 0) {
    console.log(
      `\n旧 0008 错标/待恢复行：${plan.restoreRows} 行将变回 active`
      + "（不删任何行、不动任何 save_file 字节）。",
    );
  }
  if (plan.groups.length === 0) console.log("无需重算：当前状态已符合统一比例判据。");
}

try {
  const hasColumn = async (column: string): Promise<boolean> =>
    (await sql<{ exists: boolean }[]>`
      SELECT exists(
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'portrait' AND column_name = ${column}
      ) AS exists
    `)[0]?.exists === true;

  const missing: string[] = [];
  for (const column of ["character_id", "status", "duplicate_of"]) {
    if (!(await hasColumn(column))) missing.push(column);
  }
  if (missing.length > 0) {
    throw new Error(
      `该库还没有跑过 0008（portrait 缺列：${missing.join(", ")}）。`
      + "请先用正常 migrator 升级到 0008；修订版 0008 自己会按统一判据选保留行。",
    );
  }

  const before = await fetchRows(sql);
  const plan = planPortraitIdentity(before, { mode: "post-migration" });
  const previewReport = {
    generatedAt: new Date().toISOString(),
    applied: false,
    mode: "post-migration",
    ...planPortraitIdentityReport(plan),
  };

  // 只读预演与 --apply 分开输出：--json 时 --apply 只输出一份“最终报告”，
  // 免得调用方一次拿到两段 JSON。
  if (!apply) {
    if (jsonMode) console.log(JSON.stringify(previewReport, null, 2));
    else {
      printPlan(plan, "立绘身份重算预演");
      console.log("\n本次只读预演，未写库。确认后加 --apply 在事务内重算。");
    }
    process.exitCode = plan.groups.length > 0 ? 2 : 0;
  } else if (plan.groups.length === 0) {
    if (jsonMode) console.log(JSON.stringify(previewReport, null, 2));
    else {
      printPlan(plan, "立绘身份重算预演");
      console.log("无需重算，未写库。");
    }
    process.exitCode = 0;
  } else {
    const statements = await loadRecomputeStatements();
    if (!jsonMode) {
      printPlan(plan, "立绘身份重算预演");
      console.log(`\n开始事务重算（0008 重算块 ${statements.length} 条语句）…`);
    }
    const result = await sql.begin(async (tx) => {
      // 锁住 portrait：重算期间不允许并发插入/改动同一组（读取不受影响）
      await tx.unsafe(`LOCK TABLE "portrait" IN EXCLUSIVE MODE`);
      const beforeRows = await fetchRows(tx);
      const beforeStats = await saveFileStats(tx);
      for (const statement of statements) await tx.unsafe(statement);
      const afterRows = await fetchRows(tx);
      const afterStats = await saveFileStats(tx);

      assertRowsPreserved(beforeRows, afterRows);
      if (beforeStats.rows !== afterStats.rows || beforeStats.bytes !== afterStats.bytes) {
        throw new Error(
          `重算动了 save_file（${beforeStats.rows} 行/${beforeStats.bytes} 字节 → `
          + `${afterStats.rows} 行/${afterStats.bytes} 字节），已回滚`,
        );
      }
      const residual = planPortraitIdentity(afterRows, { mode: "post-migration" });
      if (residual.groups.length > 0) {
        throw new Error(`重算后仍有 ${residual.groups.length} 组差异，已回滚（请把本输出交给审阅方）`);
      }
      return {
        beforeRows: beforeRows.length,
        changeRows: planPortraitIdentity(beforeRows, { mode: "post-migration" }).changeRows,
        afterRows: afterRows.length,
        saveFileRows: afterStats.rows,
        saveFileBytes: afterStats.bytes,
        afterPlan: residual,
      };
    });

    const appliedReport = {
      generatedAt: new Date().toISOString(),
      applied: true,
      mode: "post-migration",
      ...planPortraitIdentityReport(result.afterPlan),
      verification: {
        portraitRowsBefore: result.beforeRows,
        portraitRowsAfter: result.afterRows,
        changedRows: result.changeRows,
        saveFileRows: result.saveFileRows,
        saveFileBytes: result.saveFileBytes,
        residualConflictGroups: result.afterPlan.groups.length,
      },
    };
    if (jsonMode) {
      console.log(JSON.stringify(appliedReport, null, 2));
    } else {
      console.log(
        `\n已提交：重算 ${result.changeRows} 行；portrait 行数 ${result.beforeRows} → ${result.afterRows}，`
        + `save_file ${result.saveFileRows} 行/${result.saveFileBytes} 字节未变；重算后差异 0 组。`,
      );
    }
    process.exitCode = 0;
  }
} catch (err) {
  console.error("立绘身份重算失败：", err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  await sql.end();
}
