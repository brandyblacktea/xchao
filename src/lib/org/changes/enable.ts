/**
 * 组织扩展的启用、核对与应用（P1b-2 工单 §4）。
 *
 * 三件事分开做，各自职责清晰：
 *
 * - **核对（preview）**：算出方案会带来什么差异，**不写档、不掷骰、不推进**。
 * - **草稿（drafts）**：保存待办方案，**不改生效世界状态**。
 * - **应用（apply）**：重验版本与条件后，在同一事务里写扩展 + 兼容投影 + 快照 + 起居注。
 *
 * 三条硬约束（工单 §4）：
 * 1. 首次技术启用**只保全旧语义**——不新增任职、权力或额度；
 * 2. **无法无损表达时不启用，不半写**；
 * 3. 客户端不得提交「已成功骰点/已批准结果」，服务端一律重新核验。
 */

import { seedOrgExt } from "../seed";
import { readOrgExt, type OrgExt } from "../schema";
import { classifyBatch, type ChangeOp } from "./classify";
import { planHandover, type HandoverPlan } from "./plan";
import type { ActiveItemRow } from "./handover";
import { projectToLegacyRoster } from "../projection";

/**
 * 名册行 → 播种行。
 *
 * 名册里 `org` 可能缺失（旧档）。**不能猜归属**（P1a 的教训：一律当「朝廷」会把
 * 后宫的苏婉诗算进朝廷；按职务含「总会」猜，陆清晏「淑妃」仍被算进朝廷）。
 * 所以缺 org 就明确拒绝启用，要求先补归属——而不是给一个看着像真的答案。
 */
function toSeedRows(
  roster: { name: string; post: string; org?: string; fac?: string; fen?: string; since?: number }[],
): { rows: SeedRows | null; missing: string[] } {
  const missing: string[] = [];
  const rows: SeedRows = [];
  for (const r of roster) {
    if (!r.org) {
      missing.push(r.name);
      continue;
    }
    rows.push({ name: r.name, post: r.post, org: r.org, fac: r.fac, fen: r.fen, since: r.since });
  }
  return { rows: missing.length ? null : rows, missing };
}

type SeedRows = Parameters<typeof seedOrgExt>[1];

/** 引擎默认名册的一行（`meta.rosterDefaults`）。 */
export interface DefaultRosterRow {
  name: string;
  post: string;
  fac: string;
  org: string;
  fen: string;
  since?: number;
  by?: string;
}

/**
 * 解析启用要用的名册。
 *
 * 三种情况必须严格分开，不能都退成 `[]`：
 * - **缺字段**（旧档没有 `roster` 键）→ 用引擎默认名册；拿不到就拒绝启用；
 * - **显式 `[]`** → 仍为空（工单 §4：不补默认人物）；
 * - **非数组** → 数据坏了，明确拒绝，不猜。
 *
 * @throws ChangeRejected 无法无损取得名册时
 */
export function resolveEnableRoster(
  world: Record<string, any>,
  defaultRoster?: readonly DefaultRosterRow[] | null,
): SeedRows {
  const raw = world["roster"];
  if (raw === undefined) {
    if (!Array.isArray(defaultRoster)) {
      throw new ChangeRejected("存档缺名册，且无法取得引擎默认名册，不能无损启用");
    }
    return defaultRoster.map((r) => ({
      name: r.name,
      post: r.post,
      org: r.org,
      fac: r.fac,
      fen: r.fen,
      since: typeof r.since === "number" ? r.since : 0,
    }));
  }
  if (!Array.isArray(raw)) {
    throw new ChangeRejected("名册字段不是数组，无法无损启用");
  }
  return raw as SeedRows;
}

/** 核对结果：给人看的差异清单 + 能否执行。 */
export interface PreviewResult {
  /** 该存档当前是否已启用扩展 */
  enabled: boolean;
  /** 方案分类汇总 */
  classification: ReturnType<typeof classifyBatch>;
  /** 首次启用时的技术映射清单（未启用时才有） */
  techMapping?: {
    units: number;
    positions: number;
    characters: number;
    appointments: number;
    /** 「展示用身份不变成真实任职」等需要说明的项 */
    notes: string[];
    /** 映射明细（供逐条核对） */
    rows: { unit: string; position: string; character: string; primary: boolean }[];
  };
  /** 兼容投影里无法无损表达的人物（有则不能启用） */
  unmappable: { engineName: string; reason: string }[];
  /** 能否执行 */
  executory: boolean;
  /** 拒绝执行的原因（人话） */
  blockers: string[];
  /** 在办交接分析（启用后才有；未启用时为 undefined） */
  handover?: HandoverPlan;
  /** 版本信息，供 apply 时校验 */
  expectedSaveVersion: number;
  currentOrgRevision: number | null;
}

/** 应用结果。 */
export interface ApplyResult {
  /** 新的扩展 */
  ext: OrgExt;
  /** 兼容投影（要一并写入 `world.roster`） */
  roster: ReturnType<typeof projectToLegacyRoster>;
  /** 分类汇总（供写日志） */
  classification: ReturnType<typeof classifyBatch>;
}

/**
 * 核对方案。
 *
 * @param world 当前存档（只读，不修改）
 * @param namespace 存档命名空间（播种 ID 用）
 * @param ops 方案
 * @param saveVersion 当前 save.version
 */
export function previewPlan(
  world: Record<string, any>,
  namespace: string,
  ops: ChangeOp[],
  saveVersion: number,
  facetOf: (name: string) => string | undefined = () => undefined,
  /** 引擎默认名册（`meta.rosterDefaults`）：缺 `roster` 字段的旧档用 */
  defaultRoster?: readonly DefaultRosterRow[] | null,
): PreviewResult {
  const ext = readOrgExt(world);
  const turn = Number(world["turn"] ?? 0);
  const classification = classifyBatch(ops, { ext, turn });
  const blockers: string[] = [];

  // 未知/未定操作：整批不可执行（工单：不能以已定部分掩护未定部分）
  if (classification.blocked) {
    const undecided = classification.ops.filter((c) => c.cls === "structural-undefined");
    blockers.push(
      `含 ${undecided.length} 项尚无明确规则的操作（${undecided
        .map((c) => c.op.op)
        .join("、")}），只能留草稿，不能执行`,
    );
  }

  const result: PreviewResult = {
    enabled: ext !== null,
    classification,
    unmappable: [],
    executory: blockers.length === 0,
    blockers,
    expectedSaveVersion: saveVersion,
    currentOrgRevision: ext?.revision ?? null,
  };

  // 在办交接：谁会离开、事项交不交得掉（工单 §6）
  if (ext) {
    const plan = planHandover(ext, ops, (world["active"] as ActiveItemRow[] | undefined) ?? [], turn);
    result.handover = plan;
    if (plan.blockers.length > 0) {
      result.executory = false;
      result.blockers.push(...plan.blockers);
    }
  }

  // 一次动作一次判定：同批两条判定项在 apply 会被拒，核对阶段就要说清
  const diceCount = classification.ops.filter((c) => c.dice).length;
  if (diceCount > 1) {
    result.executory = false;
    result.blockers.push(`同批有 ${diceCount} 项需判定，须拆成多份方案分别核对（一次动作一次判定）`);
  }

  // 首次启用：算技术映射
  if (!ext && ops.some((o) => o.op === "enable-org-ext")) {
    let roster: SeedRows;
    try {
      // 缺字段用引擎默认名册；显式 [] 仍为空；非数组拒绝。
      roster = resolveEnableRoster(world, defaultRoster);
    } catch (err) {
      result.executory = false;
      result.blockers.push(err instanceof Error ? err.message : String(err));
      return result;
    }
    const { rows, missing } = toSeedRows(roster);
    if (missing.length) {
      result.executory = false;
      result.blockers.push(
        `${missing.length} 人没有归属组织（${missing.slice(0, 5).join("、")}${missing.length > 5 ? "…" : ""}），` +
          "需先补归属才能启用——不按姓名/派系猜",
      );
      return result;
    }
    const { ext: seeded, mapping } = seedOrgExt(namespace, rows!);
    const projection = projectToLegacyRoster(seeded, Number(world["turn"] ?? 0), facetOf);

    result.techMapping = {
      units: seeded.units.length,
      positions: seeded.positions.length,
      characters: seeded.characters.length,
      appointments: seeded.appointments.length,
      notes: [
        "只保全旧语义：不新增任职、权力或额度",
        "P1a 里显示用的后宫身份不会变成真实任职（工单 §4）",
        "powers/grants/requirements/flowRoles 留空——首次启用不顺便授权",
      ],
      rows: mapping.map((m) => ({
        unit: m.unit,
        position: m.position,
        character: m.character,
        primary: m.primary,
      })),
    };
    result.unmappable = projection.pending;
    if (projection.pending.length > 0) {
      result.executory = false;
      result.blockers.push(
        `${projection.pending.length} 人无法无损投影（如多人任职但未定主职），需先补配置`,
      );
    }
  }

  return result;
}

/**
 * 应用「首次技术启用」。
 *
 * **纯函数**：只算出新的 ext 与投影，不写库。写入由调用方在事务里做
 * （这样能和 save.version 的乐观锁、快照、起居注一起提交）。
 */
export function applyEnable(
  world: Record<string, any>,
  namespace: string,
  saveVersion: number,
  expectedSaveVersion: number,
  expectedOrgRevision: number | null,
  /**
   * 姓名 → 派系。**必填**：派系参与数值判定（`actor_mods`），
   * 拿不到派系就不能投影（审阅方在 P1b-1 后加的规则），否则等于猜。
   */
  facetOf: (name: string) => string | undefined = () => undefined,
  /** 引擎默认名册（`meta.rosterDefaults`）：缺 `roster` 字段的旧档用 */
  defaultRoster?: readonly DefaultRosterRow[] | null,
): ApplyResult {
  // 版本双校验（工单 §8）
  if (saveVersion !== expectedSaveVersion) {
    throw new VersionConflict(`存档版本已变（当前 ${saveVersion}，方案基于 ${expectedSaveVersion}），请重新核对`);
  }
  const ext = readOrgExt(world);
  const currentRevision = ext?.revision ?? null;
  if (currentRevision !== expectedOrgRevision) {
    throw new VersionConflict(`组织版本已变（当前 ${currentRevision}，方案基于 ${expectedOrgRevision}），请重新核对`);
  }
  if (ext) {
    throw new ChangeRejected("该存档已启用组织扩展，不能重复启用");
  }

  // 缺字段用引擎默认名册；显式 [] 仍为空；非数组/无默认名册则拒绝。
  const roster = resolveEnableRoster(world, defaultRoster);
  // 缺归属则拒绝启用（不猜）
  const { rows, missing } = toSeedRows(roster);
  if (missing.length) {
    throw new ChangeRejected(
      `${missing.length} 人没有归属组织（${missing.slice(0, 5).join("、")}），需先补归属才能启用`,
    );
  }
  const { ext: seeded } = seedOrgExt(namespace, rows!);

  const projection = projectToLegacyRoster(seeded, Number(world["turn"] ?? 0), facetOf);
  if (projection.pending.length > 0) {
    // 无法无损表达 → 不启用、不半写（工单 §4）
    throw new ChangeRejected(
      `无法无损投影：${projection.pending.map((p) => `${p.engineName}（${p.reason}）`).join("；")}`,
    );
  }

  return {
    ext: {
      ...seeded,
      revision: 1,
      enabledAtTurn: Number(world["turn"] ?? 0),
    },
    roster: projection,
    classification: classifyBatch([{ op: "enable-org-ext" }]),
  };
}

/** 版本冲突（接口 409）。 */
export class VersionConflict extends Error {
  readonly code = 409;
  constructor(message: string) {
    super(message);
    this.name = "VersionConflict";
  }
}

/** 校验拒绝（接口 3）——不留下半次执行。 */
export class ChangeRejected extends Error {
  readonly code = 3;
  constructor(message: string) {
    super(message);
    this.name = "ChangeRejected";
  }
}
