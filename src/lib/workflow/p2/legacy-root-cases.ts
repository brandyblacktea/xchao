/**
 * T07-P2 组内来源状态规则：**唯一**表驱动夹具。
 *
 * TS（`legacy-root-conflicts.ts`）与 SQL（`drizzle/0015_t07_p2_source_root.sql` 的
 * `t07_p2_legacy_root_derive`）都必须对这里每一例给出相同的 `state` / `current`：
 * - `tests/t07-p2-legacy-root-parity.test.ts` 在内存里比对 TS 与 PGlite SQL；
 * - `scripts/check-t07-p2-0015-migration.ts` 在真 PG 上比对 TS 与 SQL，
 *   并用同一批用例走「回填 → 触发器」的真实写入路径。
 *
 * 因此「简化 SQL 状态机」在测试里必然显形：任一侧改规则，另一侧立刻差分失败。
 */

export type LegacyCaseRow = {  id: string;
  status: string;
  intentType?: string | null;
  parentWorkflowId?: string | null;
  /** `"NaN"` 表示非有限时间（JSON 无法承载 NaN，真 PG 路径用该字面量）。 */
  createdAtMs?: number | "NaN" | null;
  executedVersion?: number | null;
  inheritTrust?: "explicit_revision" | null;
};

export type LegacyRootCase = {
  name: string;
  rows: LegacyCaseRow[];
  state: string;
  current: string | null;
};

const TRUST = "explicit_revision" as const;
const G = "grant";

function t(ms: number): number {
  return 1_700_000_000_000 + ms;
}

export const LEGACY_ROOT_CASES: readonly LegacyRootCase[] = [
  // ── 单行基线 ────────────────────────────────────────────────────────────
  {
    name: "S1 单条 draft → open/current",
    rows: [{ id: "a", status: "draft", intentType: G, createdAtMs: t(1) }],
    state: "open",
    current: "a",
  },
  {
    name: "S2 单条 approved 未执行 → approved",
    rows: [{ id: "a", status: "approved", intentType: G, createdAtMs: t(1) }],
    state: "approved",
    current: null,
  },
  {
    name: "S3 单条 approved executed_version=7 → executed",
    rows: [{ id: "a", status: "approved", intentType: G, createdAtMs: t(1), executedVersion: 7 }],
    state: "executed",
    current: null,
  },
  {
    name: "S4 单条 approved executed_version=0 合法 → executed",
    rows: [{ id: "a", status: "approved", intentType: G, createdAtMs: t(1), executedVersion: 0 }],
    state: "executed",
    current: null,
  },
  {
    name: "S5 单条 approved executed_version=-1 非法 → conflict_frozen",
    rows: [{ id: "a", status: "approved", intentType: G, createdAtMs: t(1), executedVersion: -1 }],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "S6 单条 rejected → rejected",
    rows: [{ id: "a", status: "rejected", intentType: G, createdAtMs: t(1) }],
    state: "rejected",
    current: null,
  },
  {
    name: "S7 单条 withdrawn → withdrawn",
    rows: [{ id: "a", status: "withdrawn", intentType: G, createdAtMs: t(1) }],
    state: "withdrawn",
    current: null,
  },
  {
    name: "S8 单条 voided → voided",
    rows: [{ id: "a", status: "voided", intentType: G, createdAtMs: t(1) }],
    state: "voided",
    current: null,
  },
  {
    name: "S9 单条未知 status → conflict_frozen",
    rows: [{ id: "a", status: "executed", intentType: G, createdAtMs: t(1) }],
    state: "conflict_frozen",
    current: null,
  },

  // ── 第六轮复审的三个实际反例（回填 + 触发器）────────────────────────────
  {
    name: "R1 同源 voided + draft（不同 intent，旧索引允许）→ conflict_frozen",
    rows: [
      { id: "v", status: "voided", intentType: "oral_edict", createdAtMs: t(1) },
      { id: "d", status: "draft", intentType: "edict_repeal", createdAtMs: t(2) },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "R2 同源独立 withdrawn + rejected → conflict_frozen",
    rows: [
      { id: "w", status: "withdrawn", intentType: G, createdAtMs: t(1) },
      { id: "r", status: "rejected", intentType: G, createdAtMs: t(2) },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "R3 单条 approved executed_version=7 → executed（旧执行，非 conflict）",
    rows: [{ id: "a", status: "approved", intentType: G, createdAtMs: t(1), executedVersion: 7 }],
    state: "executed",
    current: null,
  },

  // ── voided 永久占位 ─────────────────────────────────────────────────────
  {
    name: "V1 voided + rejected（无活动稿）→ voided",
    rows: [
      { id: "r", status: "rejected", intentType: G, createdAtMs: t(1) },
      { id: "v", status: "voided", intentType: G, createdAtMs: t(2) },
    ],
    state: "voided",
    current: null,
  },
  {
    name: "V2 voided + 2 drafts → conflict_frozen（F10）",
    rows: [
      { id: "v", status: "voided", intentType: G, createdAtMs: t(1) },
      { id: "d1", status: "draft", intentType: G, createdAtMs: t(2) },
      { id: "d2", status: "awaiting_review", intentType: G, createdAtMs: t(3) },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "V3 voided + 单条 draft → conflict_frozen（作废占位不得重开）",
    rows: [
      { id: "v", status: "voided", intentType: G, createdAtMs: t(1) },
      { id: "d", status: "draft", intentType: G, createdAtMs: t(2) },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "V4 voided + 可信 r→w→approved → voided 占位优先",
    rows: [
      { id: "r", status: "rejected", intentType: G, createdAtMs: t(1) },
      {
        id: "w",
        status: "withdrawn",
        intentType: G,
        parentWorkflowId: "r",
        createdAtMs: t(2),
        inheritTrust: TRUST,
      },
      {
        id: "a",
        status: "approved",
        intentType: G,
        parentWorkflowId: "w",
        createdAtMs: t(3),
        inheritTrust: TRUST,
      },
      { id: "v", status: "voided", intentType: G, createdAtMs: t(4) },
    ],
    state: "voided",
    current: null,
  },

  // ── 活动稿组合 ──────────────────────────────────────────────────────────
  {
    name: "O1 两条 draft 同源 → conflict_frozen（F1）",
    rows: [
      { id: "d1", status: "draft", intentType: G, createdAtMs: t(1) },
      { id: "d2", status: "draft", intentType: G, createdAtMs: t(2) },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "O2 同源多 intent 两条 draft → conflict_frozen",
    rows: [
      { id: "d1", status: "draft", intentType: "oral_edict", createdAtMs: t(1) },
      { id: "d2", status: "draft", intentType: "edict_repeal", createdAtMs: t(2) },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "O3 rejected + draft(parent=null) → conflict_frozen",
    rows: [
      { id: "r", status: "rejected", intentType: G, createdAtMs: t(1) },
      { id: "d", status: "draft", intentType: G, createdAtMs: t(2) },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "O4 approved + draft → conflict_frozen（F6）",
    rows: [
      { id: "a", status: "approved", intentType: G, createdAtMs: t(1) },
      { id: "d", status: "draft", intentType: G, parentWorkflowId: "a", createdAtMs: t(2), inheritTrust: TRUST },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "O5 executed + 活动稿 → conflict_frozen（F11）",
    rows: [
      { id: "a", status: "approved", intentType: G, createdAtMs: t(1), executedVersion: 1 },
      { id: "d", status: "draft", intentType: G, createdAtMs: t(2) },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "O6 executed + 未执行 approved → conflict_frozen（F4）",
    rows: [
      { id: "a1", status: "approved", intentType: G, createdAtMs: t(1), executedVersion: 1 },
      { id: "a2", status: "approved", intentType: G, createdAtMs: t(2) },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "O7 executed(0) + 未执行 approved → conflict_frozen",
    rows: [
      { id: "a1", status: "approved", intentType: G, createdAtMs: t(1), executedVersion: 0 },
      { id: "a2", status: "approved", intentType: G, createdAtMs: t(2) },
    ],
    state: "conflict_frozen",
    current: null,
  },

  // ── 缺证据 ──────────────────────────────────────────────────────────────
  {
    name: "E1 缺 inheritTrust 的 rejected→draft → conflict_frozen",
    rows: [
      { id: "r", status: "rejected", intentType: G, createdAtMs: t(1) },
      { id: "d", status: "draft", intentType: G, parentWorkflowId: "r", createdAtMs: t(2) },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "E2 缺 intent_type 的边 → conflict_frozen",
    rows: [
      { id: "r", status: "rejected", createdAtMs: t(1) },
      {
        id: "d",
        status: "draft",
        parentWorkflowId: "r",
        createdAtMs: t(2),
        inheritTrust: TRUST,
      },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "E2b 空串 intent_type 可信链边 → conflict_frozen（与 NOT NULL schema 历史兼容）",
    rows: [
      { id: "r", status: "rejected", intentType: "", createdAtMs: t(1) },
      {
        id: "d",
        status: "draft",
        intentType: "",
        parentWorkflowId: "r",
        createdAtMs: t(2),
        inheritTrust: TRUST,
      },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "E2c 空白 intent_type → conflict_frozen",
    rows: [
      { id: "r", status: "rejected", intentType: "  ", createdAtMs: t(1) },
      {
        id: "d",
        status: "draft",
        intentType: "\t",
        parentWorkflowId: "r",
        createdAtMs: t(2),
        inheritTrust: TRUST,
      },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "E3 父子 intent 不同 → conflict_frozen",
    rows: [
      { id: "r", status: "rejected", intentType: "oral_edict", createdAtMs: t(1) },
      {
        id: "d",
        status: "draft",
        intentType: "edict_repeal",
        parentWorkflowId: "r",
        createdAtMs: t(2),
        inheritTrust: TRUST,
      },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "E4 子不晚于父（同一时刻）→ conflict_frozen",
    rows: [
      { id: "r", status: "rejected", intentType: G, createdAtMs: t(1) },
      {
        id: "d",
        status: "draft",
        intentType: G,
        parentWorkflowId: "r",
        createdAtMs: t(1),
        inheritTrust: TRUST,
      },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "E5 NaN 时间 → conflict_frozen",
    rows: [
      { id: "r", status: "rejected", intentType: G, createdAtMs: t(1) },
      {
        id: "d",
        status: "draft",
        intentType: G,
        parentWorkflowId: "r",
        createdAtMs: "NaN",
        inheritTrust: TRUST,
      },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "E6 缺 created_at → conflict_frozen",
    rows: [
      { id: "r", status: "rejected", intentType: G },
      { id: "d", status: "draft", intentType: G, parentWorkflowId: "r", inheritTrust: TRUST },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "E7 parent 指向不存在的行 → conflict_frozen",
    rows: [{ id: "d", status: "draft", intentType: G, parentWorkflowId: "missing", createdAtMs: t(1) }],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "E8 自指 parent → conflict_frozen",
    rows: [{ id: "d", status: "draft", intentType: G, parentWorkflowId: "d", createdAtMs: t(1) }],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "E9 rejected 互指环 → conflict_frozen",
    rows: [
      { id: "a", status: "rejected", intentType: G, parentWorkflowId: "b", createdAtMs: t(1), inheritTrust: TRUST },
      { id: "b", status: "rejected", intentType: G, parentWorkflowId: "a", createdAtMs: t(2), inheritTrust: TRUST },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "E10 前驱分叉（r→w1、r→w2）→ conflict_frozen",
    rows: [
      { id: "r", status: "rejected", intentType: G, createdAtMs: t(1) },
      {
        id: "w1",
        status: "withdrawn",
        intentType: G,
        parentWorkflowId: "r",
        createdAtMs: t(2),
        inheritTrust: TRUST,
      },
      {
        id: "w2",
        status: "withdrawn",
        intentType: G,
        parentWorkflowId: "r",
        createdAtMs: t(3),
        inheritTrust: TRUST,
      },
    ],
    state: "conflict_frozen",
    current: null,
  },

  // ── 独立终态 ────────────────────────────────────────────────────────────
  {
    name: "T1 两个独立 rejected → conflict_frozen（F3）",
    rows: [
      { id: "r1", status: "rejected", intentType: G, createdAtMs: t(1) },
      { id: "r2", status: "rejected", intentType: G, createdAtMs: t(2) },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "T2 两个独立 withdrawn → conflict_frozen",
    rows: [
      { id: "w1", status: "withdrawn", intentType: G, createdAtMs: t(1) },
      { id: "w2", status: "withdrawn", intentType: G, createdAtMs: t(2) },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "T3 两个独立 approved → conflict_frozen",
    rows: [
      { id: "a1", status: "approved", intentType: G, createdAtMs: t(1) },
      { id: "a2", status: "approved", intentType: G, createdAtMs: t(2) },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "T4 独立 rejected + 独立 approved → conflict_frozen",
    rows: [
      { id: "r", status: "rejected", intentType: G, createdAtMs: t(1) },
      { id: "a", status: "approved", intentType: G, createdAtMs: t(2) },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "T5 独立 rejected + 无关 w→approved → conflict_frozen",
    rows: [
      { id: "r", status: "rejected", intentType: G, createdAtMs: t(1) },
      { id: "w", status: "withdrawn", intentType: G, createdAtMs: t(5) },
      {
        id: "a",
        status: "approved",
        intentType: G,
        parentWorkflowId: "w",
        createdAtMs: t(6),
        inheritTrust: TRUST,
      },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "T6 独立 rejected + 无关 w→d → conflict_frozen",
    rows: [
      { id: "r", status: "rejected", intentType: G, createdAtMs: t(1) },
      { id: "w", status: "withdrawn", intentType: G, createdAtMs: t(5) },
      {
        id: "d",
        status: "draft",
        intentType: G,
        parentWorkflowId: "w",
        createdAtMs: t(6),
        inheritTrust: TRUST,
      },
    ],
    state: "conflict_frozen",
    current: null,
  },

  // ── 可信单链（有活动稿）──────────────────────────────────────────────────
  {
    name: "C1 可信 rejected→draft → open/current=d",
    rows: [
      { id: "r", status: "rejected", intentType: G, createdAtMs: t(1) },
      {
        id: "d",
        status: "draft",
        intentType: G,
        parentWorkflowId: "r",
        createdAtMs: t(2),
        inheritTrust: TRUST,
      },
    ],
    state: "open",
    current: "d",
  },
  {
    name: "C2 可信 r→w→d 唯一链 → open/current=d",
    rows: [
      { id: "r", status: "rejected", intentType: G, createdAtMs: t(1) },
      {
        id: "w",
        status: "withdrawn",
        intentType: G,
        parentWorkflowId: "r",
        createdAtMs: t(2),
        inheritTrust: TRUST,
      },
      {
        id: "d",
        status: "awaiting_drafter",
        intentType: G,
        parentWorkflowId: "w",
        createdAtMs: t(3),
        inheritTrust: TRUST,
      },
    ],
    state: "open",
    current: "d",
  },
  {
    name: "C3 四段可信链 r→w→r2→d → open/current=d",
    rows: [
      { id: "r", status: "rejected", intentType: G, createdAtMs: t(1) },
      {
        id: "w",
        status: "withdrawn",
        intentType: G,
        parentWorkflowId: "r",
        createdAtMs: t(2),
        inheritTrust: TRUST,
      },
      {
        id: "r2",
        status: "rejected",
        intentType: G,
        parentWorkflowId: "w",
        createdAtMs: t(3),
        inheritTrust: TRUST,
      },
      {
        id: "d",
        status: "awaiting_execution",
        intentType: G,
        parentWorkflowId: "r2",
        createdAtMs: t(4),
        inheritTrust: TRUST,
      },
    ],
    state: "open",
    current: "d",
  },
  {
    name: "C4 可信 r→w 无活动稿 → withdrawn（链尾）",
    rows: [
      { id: "r", status: "rejected", intentType: G, createdAtMs: t(1) },
      {
        id: "w",
        status: "withdrawn",
        intentType: G,
        parentWorkflowId: "r",
        createdAtMs: t(2),
        inheritTrust: TRUST,
      },
    ],
    state: "withdrawn",
    current: null,
  },
  {
    name: "C5 可信 w→r 无活动稿 → rejected（链尾）",
    rows: [
      { id: "w", status: "withdrawn", intentType: G, createdAtMs: t(1) },
      {
        id: "r",
        status: "rejected",
        intentType: G,
        parentWorkflowId: "w",
        createdAtMs: t(2),
        inheritTrust: TRUST,
      },
    ],
    state: "rejected",
    current: null,
  },

  // ── 多级可信链 → approved ───────────────────────────────────────────────
  {
    name: "A1 可信 rejected→approved（未执行）→ approved",
    rows: [
      { id: "r", status: "rejected", intentType: G, createdAtMs: t(1) },
      {
        id: "a",
        status: "approved",
        intentType: G,
        parentWorkflowId: "r",
        createdAtMs: t(2),
        inheritTrust: TRUST,
      },
    ],
    state: "approved",
    current: null,
  },
  {
    name: "A2 可信 r→w→approved → approved",
    rows: [
      { id: "r", status: "rejected", intentType: G, createdAtMs: t(1) },
      {
        id: "w",
        status: "withdrawn",
        intentType: G,
        parentWorkflowId: "r",
        createdAtMs: t(2),
        inheritTrust: TRUST,
      },
      {
        id: "a",
        status: "approved",
        intentType: G,
        parentWorkflowId: "w",
        createdAtMs: t(3),
        inheritTrust: TRUST,
      },
    ],
    state: "approved",
    current: null,
  },
  {
    name: "A3 可信 w→r→approved → approved",
    rows: [
      { id: "w", status: "withdrawn", intentType: G, createdAtMs: t(1) },
      {
        id: "r",
        status: "rejected",
        intentType: G,
        parentWorkflowId: "w",
        createdAtMs: t(2),
        inheritTrust: TRUST,
      },
      {
        id: "a",
        status: "approved",
        intentType: G,
        parentWorkflowId: "r",
        createdAtMs: t(3),
        inheritTrust: TRUST,
      },
    ],
    state: "approved",
    current: null,
  },
  {
    name: "A4 r→w→approved 末边缺 inheritTrust → conflict_frozen",
    rows: [
      { id: "r", status: "rejected", intentType: G, createdAtMs: t(1) },
      {
        id: "w",
        status: "withdrawn",
        intentType: G,
        parentWorkflowId: "r",
        createdAtMs: t(2),
        inheritTrust: TRUST,
      },
      { id: "a", status: "approved", intentType: G, parentWorkflowId: "w", createdAtMs: t(3) },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "A5 可信 r→w→approved 且带 executed_version=3 → executed",
    rows: [
      { id: "r", status: "rejected", intentType: G, createdAtMs: t(1) },
      {
        id: "w",
        status: "withdrawn",
        intentType: G,
        parentWorkflowId: "r",
        createdAtMs: t(2),
        inheritTrust: TRUST,
      },
      {
        id: "a",
        status: "approved",
        intentType: G,
        parentWorkflowId: "w",
        createdAtMs: t(3),
        inheritTrust: TRUST,
        executedVersion: 3,
      },
    ],
    state: "executed",
    current: null,
  },
  {
    name: "A6 可信 r→w→approved 且 executed_version=-1 → conflict_frozen",
    rows: [
      { id: "r", status: "rejected", intentType: G, createdAtMs: t(1) },
      {
        id: "w",
        status: "withdrawn",
        intentType: G,
        parentWorkflowId: "r",
        createdAtMs: t(2),
        inheritTrust: TRUST,
      },
      {
        id: "a",
        status: "approved",
        intentType: G,
        parentWorkflowId: "w",
        createdAtMs: t(3),
        inheritTrust: TRUST,
        executedVersion: -1,
      },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "A7 可信 r→w→approved 但链外还有一条 withdrawn → conflict_frozen",
    rows: [
      { id: "r", status: "rejected", intentType: G, createdAtMs: t(1) },
      {
        id: "w",
        status: "withdrawn",
        intentType: G,
        parentWorkflowId: "r",
        createdAtMs: t(2),
        inheritTrust: TRUST,
      },
      {
        id: "a",
        status: "approved",
        intentType: G,
        parentWorkflowId: "w",
        createdAtMs: t(3),
        inheritTrust: TRUST,
      },
      { id: "w2", status: "withdrawn", intentType: G, createdAtMs: t(4) },
    ],
    state: "conflict_frozen",
    current: null,
  },

  // ── 旧执行 / 撤销（executor 只写 executed_version）──────────────────────
  {
    name: "X1 已执行被撤销为 voided → voided（撤销不重开）",
    rows: [
      { id: "a", status: "voided", intentType: G, createdAtMs: t(1), executedVersion: 2 },
    ],
    state: "voided",
    current: null,
  },
  {
    name: "X2 撤销后重新起草（voided + 新 draft）→ conflict_frozen",
    rows: [
      { id: "a", status: "voided", intentType: G, createdAtMs: t(1), executedVersion: 2 },
      { id: "d", status: "draft", intentType: G, createdAtMs: t(2) },
    ],
    state: "conflict_frozen",
    current: null,
  },
  {
    name: "X3 执行后回到 awaiting_review（fail-closed 退审）+ 无其它行 → open",
    rows: [
      { id: "a", status: "awaiting_review", intentType: G, createdAtMs: t(1) },
    ],
    state: "open",
    current: "a",
  },
];
