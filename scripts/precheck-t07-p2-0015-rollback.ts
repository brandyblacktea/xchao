/**
 * T07-P2 0015 回滚前检查（须人工 remediation 后再执行 0015_down.sql）。
 *
 *   npx tsx scripts/precheck-t07-p2-0015-rollback.ts
 */
import postgres from "postgres";

const url = process.env.DATABASE_URL ?? process.env.DATABASE_URL_UNPOOLED ?? "";
if (!url) {
  console.error("FAIL  需要 DATABASE_URL");
  process.exit(1);
}

const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });

type Issue = { code: string; detail: string };

async function collectIssues(): Promise<Issue[]> {
  const issues: Issue[] = [];

  const p2 = (await sql`
    select count(*)::int as n from public.governance_workflow where protocol_version = 2
  `) as unknown as { n: number }[];
  if (Number(p2[0]?.n ?? 0) > 0) {
    issues.push({ code: "P2_PROTOCOL_ROWS", detail: `protocol_version=2 行数=${p2[0]!.n}` });
  }

  const linked = (await sql`
    select count(*)::int as n from public.governance_workflow where source_root_id is not null
  `) as unknown as { n: number }[];
  if (Number(linked[0]?.n ?? 0) > 0) {
    issues.push({
      code: "SOURCE_ROOT_LINKED",
      detail: `已关联 source_root 的 workflow=${linked[0]!.n}；须先解链或接受不可回滚`,
    });
  }

  const oralDup = (await sql.unsafe(`
    select save_id, source_message_id, intent_type, count(*)::int as n
    from public.governance_workflow
    where source_message_id is not null and status <> 'withdrawn'
    group by 1,2,3 having count(*) > 1
    limit 5
  `)) as unknown as { save_id: string; source_message_id: string; intent_type: string; n: number }[];
  if (oralDup.length > 0) {
    issues.push({
      code: "ORAL_DECREE_DUP",
      detail: `恢复 oral 唯一索引将失败；样例组数=${oralDup.length} 首组 n=${oralDup[0]!.n}`,
    });
  }

  const summonDup = (await sql.unsafe(`
    select save_id, conversation_id, summon_no, intent_type, count(*)::int as n
    from public.governance_workflow
    where source_mode = 'summon' and status <> 'withdrawn'
    group by 1,2,3,4 having count(*) > 1
    limit 5
  `)) as unknown as { n: number }[];
  if (summonDup.length > 0) {
    issues.push({
      code: "SUMMON_DUP",
      detail: `恢复 summon 唯一索引将失败；样例组数=${summonDup.length}`,
    });
  }

  const rootTable = (await sql`
    select count(*)::int as n from information_schema.tables
    where table_schema = 'public' and table_name = 'workflow_source_root'
  `) as unknown as { n: number }[];
  if (Number(rootTable[0]?.n ?? 0) === 0) {
    issues.push({ code: "NO_0015", detail: "workflow_source_root 不存在，无需 0015 回滚" });
  }

  return issues;
}

try {
  const issues = await collectIssues();
  if (issues.length === 0) {
    console.log("PASS  0015 回滚前检查通过（仍须站主批准）");
    process.exit(0);
  }
  console.log("BLOCK  0015 回滚被阻断，须人工处理：");
  for (const i of issues) {
    console.log(`  - ${i.code}: ${i.detail}`);
  }
  process.exit(2);
} finally {
  await sql.end({ timeout: 1 });
}
