/**
 * 0008 迁移前的只读预演：找出“同一人物同一标签组合”的既有重复行。
 *
 * 用法：
 *   DATABASE_URL=postgres://…/xchao_t02_xxx npx tsx scripts/preflight-portrait-identity.ts [--json]
 *
 * 只 SELECT，不建表、不写 portrait/save_file、不改迁移状态。退出码：
 *   0 = 无冲突；2 = 有冲突（报告已打印）；1 = 运行错误。
 *
 * 规则与 0008 完全一致：能按当前 world.org_ext 映射到稳定 ID 就映射，
 * 映射不上保留 character_key；保留行按 2:3 → 手动选中 → 选中 → 最早 → id。
 */

import postgres from "postgres";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("SKIP: 未设置 DATABASE_URL");
  process.exit(2);
}

interface Row {
  id: string;
  save_id: string;
  character_key: string;
  character_id: string;
  outfit: string;
  expression: string;
  state: string;
  path: string;
  width: number;
  height: number;
  selected: boolean;
  source: string;
  created_at: string;
  size: number | null;
  sha256: string | null;
}

const sql = postgres(url, { max: 1, prepare: false });

function validRatio(r: Row): boolean {
  return r.width > 0 && r.height > 0 && Math.abs(r.width / r.height - 2 / 3) / (2 / 3) <= 0.02;
}

function canonicalRank(a: Row, b: Row): number {
  const ar = validRatio(a) ? 1 : 0;
  const br = validRatio(b) ? 1 : 0;
  if (ar !== br) return br - ar;
  const am = a.selected && a.source === "manual" ? 1 : 0;
  const bm = b.selected && b.source === "manual" ? 1 : 0;
  if (am !== bm) return bm - am;
  if (a.selected !== b.selected) return a.selected ? -1 : 1;
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

try {
  const hasStatus = (await sql<{ exists: boolean }[]>`
    select exists(
      select 1 from information_schema.columns
      where table_schema = 'public' and table_name = 'portrait' and column_name = 'status'
    ) as exists
  `)[0]?.exists === true;
  const activeOnly = hasStatus ? sql`where p.status = 'active'` : sql``;

  const rows = await sql<Row[]>`
    select p.id, p.save_id, p.character_key,
      coalesce((
        select c ->> 'id'
        from jsonb_array_elements((convert_from(sf_world.content, 'UTF8')::jsonb -> 'org_ext') -> 'characters') as c
        where c ->> 'id' = p.character_key or c ->> 'engineName' = p.character_key
        limit 1
      ), p.character_key) as character_id,
      p.outfit, p.expression, p.state, p.path, p.width, p.height,
      p.selected, p.source, p.created_at::text,
      sf.size, sf.sha256
    from portrait p
    left join save_file sf on sf.save_id = p.save_id and sf.path = p.path
    left join lateral (
      select content from save_file
      where save_id = p.save_id and path = 'world.json'
      limit 1
    ) sf_world on true
    ${activeOnly}
    order by p.save_id, p.character_key, p.outfit, p.expression, p.state, p.path
  `;

  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const key = `${r.save_id}|${r.character_id}|${r.outfit}|${r.expression}|${r.state}`;
    const list = groups.get(key) ?? [];
    list.push(r);
    groups.set(key, list);
  }

  const conflicts = [...groups.entries()]
    .filter(([, list]) => list.length > 1)
    .map(([key, list]) => {
      const sorted = [...list].sort(canonicalRank);
      const canonical = sorted[0]!;
      return {
        key,
        saveId: canonical.save_id,
        characterId: canonical.character_id,
        labels: { outfit: canonical.outfit, expression: canonical.expression, state: canonical.state },
        canonical: {
          id: canonical.id,
          characterKey: canonical.character_key,
          path: canonical.path,
          size: canonical.size,
          sha256: canonical.sha256,
          selected: canonical.selected,
          source: canonical.source,
          reason: validRatio(canonical) ? "2:3" : "ratio-invalid",
        },
        duplicates: sorted.slice(1).map((r) => ({
          id: r.id,
          characterKey: r.character_key,
          path: r.path,
          size: r.size,
          sha256: r.sha256,
          selected: r.selected,
          source: r.source,
          reason: "same_combo",
        })),
        selectionPlan: sorted.some((r) => r.selected)
          ? `selected -> ${canonical.id}（${sorted.some((r) => r.selected && r.source === "manual") ? "manual" : "已有选择"}）`
          : "无选中，保持未选中",
      };
    });

  const report = {
    generatedAt: new Date().toISOString(),
    conflictGroups: conflicts.length,
    conflictRows: conflicts.reduce((n, g) => n + g.duplicates.length, 0),
    groups: conflicts,
  };

  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`0008 预演：${conflicts.length} 组冲突，${report.conflictRows} 行重复`);
    for (const g of conflicts) {
      console.log(`\n[${g.saveId}] ${g.characterId} / ${g.labels.outfit}|${g.labels.expression}|${g.labels.state}`);
      console.log(`  保留 ${g.canonical.id} ${g.canonical.path} (${g.canonical.reason})`);
      for (const d of g.duplicates) console.log(`  标记 duplicate ${d.id} ${d.path} (${d.reason})`);
      console.log(`  ${g.selectionPlan}`);
    }
    if (conflicts.length === 0) console.log("0008 预演：没有冲突组。");
  }
  process.exitCode = conflicts.length > 0 ? 2 : 0;
} catch (err) {
  console.error("0008 预演失败：", err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  await sql.end();
}
