import { readFileSync } from "node:fs";
import path from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { LEGACY_ROOT_CASES, type LegacyCaseRow } from "@/lib/workflow/p2/legacy-root-cases";
import { legacyCaseRowToDomain } from "@/lib/workflow/p2/legacy-root-case-map";
import {
  deriveLegacyCurrentWorkflowId,
  deriveLegacyRootState,
} from "@/lib/workflow/p2/legacy-root-conflicts";

/**
 * SQL ↔ TS 差分：同一份 `LEGACY_ROOT_CASES` 喂 `t07_p2_legacy_root_derive`（真 plpgsql，
 * 从迁移文件里原样抽取，不复制粘贴）与 TS 的 deriveLegacy*，两侧必须逐例一致。
 *
 * 存在的理由：0015 的触发器曾自己另写一套简化状态机，与已审的
 * `legacy-root-conflicts.ts` 不一致，导致 voided+draft 被重开、独立 withdrawn+rejected
 * 被洗成 rejected、approved/executed_version=7 被误判 conflict_frozen。
 * 只要还有人想「简化 SQL 一侧」，这一组就会红。
 */

const migrationSql = readFileSync(
  path.resolve(import.meta.dirname, "..", "drizzle", "0015_t07_p2_source_root.sql"),
  "utf8",
);

/** 只抽取 intent 语义 helper + derive 函数（不跑整条迁移链）。 */
function extractIntentHelper(): string {
  const marker = "CREATE OR REPLACE FUNCTION public.t07_p2_intent_semantically_present(t text)";
  const start = migrationSql.indexOf(marker);
  expect(start, "迁移文件里找不到 t07_p2_intent_semantically_present").toBeGreaterThan(-1);
  const end = migrationSql.indexOf("$$;", start);
  expect(end, "intent helper 没有以 $$; 结束").toBeGreaterThan(start);
  return migrationSql.slice(start, end + "$$;".length);
}

function extractDeriveFunction(): string {
  const marker = 'CREATE OR REPLACE FUNCTION public.t07_p2_legacy_root_derive(p_rows jsonb)';
  const start = migrationSql.indexOf(marker);
  expect(start, "迁移文件里找不到 t07_p2_legacy_root_derive").toBeGreaterThan(-1);
  const end = migrationSql.indexOf("$fn$;", start);
  expect(end, "derive 函数没有以 $fn$; 结束").toBeGreaterThan(start);
  return migrationSql.slice(start, end + "$fn$;".length);
}

function toSqlRow(r: LegacyCaseRow): Record<string, unknown> {
  return {
    id: r.id,
    status: r.status,
    intent_type: r.intentType ?? null,
    parent_workflow_id: r.parentWorkflowId ?? null,
    created_ms:
      r.createdAtMs === undefined || r.createdAtMs === null
        ? null
        : r.createdAtMs === "NaN"
          ? "NaN"
          : r.createdAtMs,
    executed_version: r.executedVersion ?? null,
    parent_inherit_trust: r.inheritTrust ?? null,
  };
}

describe("t07-p2 legacy root SQL ↔ TS 差分（PGlite 真 plpgsql）", () => {
  const db = new PGlite();

  beforeAll(async () => {
    await db.exec(extractIntentHelper());
    await db.exec(extractDeriveFunction());
  }, 60_000);

  afterAll(async () => {
    await db.close();
  });

  it.each(LEGACY_ROOT_CASES.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    const res = await db.query<{ root_state: string; current_id: string | null }>(
      "select root_state, current_id from public.t07_p2_legacy_root_derive($1::jsonb)",
      [JSON.stringify(c.rows.map(toSqlRow))],
    );
    expect(res.rows, "SQL 必须恰好返回一行").toHaveLength(1);
    const sqlState = res.rows[0]!.root_state;
    const sqlCurrent = res.rows[0]!.current_id;
    const tsRows = c.rows.map(legacyCaseRowToDomain);

    expect(sqlState, `SQL state 与夹具不符：${c.name}`).toBe(c.state);
    expect(sqlCurrent, `SQL current 与夹具不符：${c.name}`).toBe(c.current);
    expect(sqlState, `SQL 与 TS 的 state 不一致：${c.name}`).toBe(deriveLegacyRootState(tsRows));
    expect(sqlCurrent, `SQL 与 TS 的 current 不一致：${c.name}`).toBe(
      deriveLegacyCurrentWorkflowId(tsRows),
    );
  });

  it("空组与 NULL 输入不抛错（回填/触发器边界）", async () => {
    for (const input of ["[]", "null"]) {
      const res = await db.query<{ root_state: string; current_id: string | null }>(
        `select root_state, current_id from public.t07_p2_legacy_root_derive(${input === "null" ? "NULL" : "'[]'::jsonb"})`,
      );
      expect(res.rows).toHaveLength(1);
      expect(res.rows[0]!.root_state).toBe("conflict_frozen");
      expect(res.rows[0]!.current_id).toBeNull();
    }
  });

  it.each(["\u00A0", "\uFEFF", "\u202F"] as const)(
    "Unicode 空白 intent %j：SQL derive 与 TS 同为 conflict_frozen",
    async (intentChar) => {
      const payload = [
        {
          id: "r",
          status: "rejected",
          intent_type: intentChar,
          parent_workflow_id: null,
          created_ms: 1000,
          executed_version: null,
          parent_inherit_trust: null,
        },
        {
          id: "d",
          status: "draft",
          intent_type: intentChar,
          parent_workflow_id: "r",
          created_ms: 2000,
          executed_version: null,
          parent_inherit_trust: "explicit_revision",
        },
      ];
      const res = await db.query<{ root_state: string; current_id: string | null }>(
        "select root_state, current_id from public.t07_p2_legacy_root_derive($1::jsonb)",
        [JSON.stringify(payload)],
      );
      const tsRows = payload.map((r) =>
        legacyCaseRowToDomain({
          id: r.id,
          status: r.status as "rejected",
          intentType: r.intent_type,
          parentWorkflowId: r.parent_workflow_id,
          createdAtMs: r.created_ms,
          inheritTrust: r.parent_inherit_trust as "explicit_revision",
        }),
      );
      expect(res.rows[0]!.root_state).toBe("conflict_frozen");
      expect(res.rows[0]!.current_id).toBeNull();
      expect(deriveLegacyRootState(tsRows)).toBe("conflict_frozen");
    },
  );
});
