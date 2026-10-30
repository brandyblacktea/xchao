import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import {
  FLOW_ROLES,
  JIAJING_PRESET,
  POSITION_REFS,
  POWERS,
  PRESET_ID,
  PRESET_NAMESPACE,
  REQUIREMENTS,
} from "@/lib/org/presets/jiajing-powers-v1";
import { readOrgExt, type OrgExt } from "@/lib/org/schema";
import { seedOrgExt } from "@/lib/org/seed";

/**
 * 「嘉靖初设职权」预设包（`jiajing-v1`）的只读回归。
 *
 * 这组测试不做装载、不写任何存档，只回答产品方会问的四类问题：
 * 1. **不新设岗位**：预设引用的 15 个岗位是不是默认世界 `seedOrgExt` 实际产出的那 15 个；
 * 2. **引用都成立**：每个 `positionId`／`powerId` 都存在，事项要求引用的权力确实覆盖该事项；
 * 3. **枚举合法**：事项类别来自引擎 `types`、流程节点来自 schema，额度单位、账本、
 *    同一岗位不重复授予同一事项；
 * 4. **能过组织数据契约**：把三张表装进默认世界 ext 后 `readOrgExt` 结构校验通过。
 *
 * 默认世界（`python3 sim.py init`）没有 `roster` 字段；首次启用组织扩展时由引擎
 * `rosterDefaults`（缺名册旧档的默认名册）播种（见 `src/lib/org/changes/enable.ts`），
 * 所以这里用同一来源，才是「默认世界实际产出的岗位」。
 */

interface EngineMeta {
  types: string[];
  rosterDefaults: { name: string; post: string; org: string; fac: string; fen: string; since?: number; by?: string }[];
}

const PYTHON = process.env.PYTHON_BIN ?? "python3";
/** 流程节点是 schema 的固定枚举（`FlowRoleRow.node`），不属于引擎事项类别。 */
const FLOW_NODES = ["draft", "review", "seal", "dispatch", "handle"] as const;
/** `PowerRow.limitUnit` 允许的全部单位（与 `src/lib/org/schema.ts` 的 zod 枚举一致）。 */
const LIMIT_UNITS = ["万两", "万石", "万人", "两", "石"];
/** SPEC §2.2 的三个账本：太仓（国库银）、内帑（皇帝私库）、总会（内帑皇产独立账本）。 */
const LEDGERS = ["太仓", "内帑", "总会"];

/** 跑一段 Python 并解析 JSON 输出；取默认世界与引擎元数据用。 */
function runPythonJson<T>(code: string): T {
  const out = execFileSync(PYTHON, ["-c", code], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: { ...process.env, PYTHONHASHSEED: "0", PYTHONIOENCODING: "utf-8" },
  });
  return JSON.parse(out) as T;
}

/** 从 `api/engine/index.py` 的 `meta_op` 取引擎事项类别与默认名册（不另抄一份规则）。 */
function readEngineMeta(): EngineMeta {
  const script = path.join(process.cwd(), "api", "engine", "index.py");
  const code = [
    "import sys, json, os",
    `sys.path.insert(0, os.path.dirname(${JSON.stringify(script)}))`,
    "import importlib.util",
    `spec = importlib.util.spec_from_file_location('eng', ${JSON.stringify(script)})`,
    "m = importlib.util.module_from_spec(spec); sys.modules['eng'] = m",
    "spec.loader.exec_module(m)",
    "print(json.dumps(m.run({'meta_op': True})['meta'], ensure_ascii=False))",
  ].join("\n");
  return runPythonJson<EngineMeta>(code);
}

/** 把预设三张表装进默认世界 ext（模拟 T04 切片三装载后的最终数据形态，只用于校验）。 */
function mountPresetOntoSeed(seeded: OrgExt): OrgExt {
  const powerIdsByPosition = new Map<string, string[]>();
  for (const power of POWERS) {
    if (!power.positionId) continue;
    const list = powerIdsByPosition.get(power.positionId) ?? [];
    list.push(power.id);
    powerIdsByPosition.set(power.positionId, list);
  }
  return {
    ...seeded,
    positions: seeded.positions.map((position) => ({
      ...position,
      powerIds: powerIdsByPosition.get(position.id) ?? [],
    })),
    powers: POWERS.map((power) => ({ ...power, actions: [...power.actions] })),
    requirements: REQUIREMENTS.map((requirement) => ({ ...requirement, roles: { ...requirement.roles } })),
    flowRoles: FLOW_ROLES.map((flow) => ({ ...flow, positionIds: [...flow.positionIds] })),
  };
}

const positionKey = (unit: string, name: string): string => `${unit}|${name}`;

let world: Record<string, unknown>;
let meta: EngineMeta;
let seeded: OrgExt;

beforeAll(() => {
  // 1) 默认世界：python3 sim.py init（与任务书口径一致）。
  const dir = mkdtempSync(path.join(tmpdir(), "xchao-jiajing-preset-"));
  const worldFile = path.join(dir, "world.json");
  execFileSync(PYTHON, ["sim.py", "--world", worldFile, "init", "--force"], { cwd: process.cwd() });
  world = JSON.parse(readFileSync(worldFile, "utf8")) as Record<string, unknown>;

  // 2) 默认名册与事项类别：从引擎元数据取，不手抄。
  meta = readEngineMeta();
  // 3) 与首次启用组织扩展相同的播种入口（设备世界无 roster，用 rosterDefaults）。
  seeded = seedOrgExt(PRESET_NAMESPACE, meta.rosterDefaults).ext;
}, 60_000);

describe("默认世界与预设岗位：不新设、不遗漏", () => {
  it("默认世界 init 后没有 org_ext（预设不改变零职权基线）", () => {
    expect(world.org_ext).toBeUndefined();
    expect((world as { roster?: unknown }).roster).toBeUndefined();
  });

  it("seedOrgExt 对默认名册产出 15 个岗位", () => {
    expect(meta.rosterDefaults.length).toBe(15);
    expect(seeded.positions.length).toBe(15);
    expect(seeded.units.map((unit) => unit.name).sort()).toEqual(["总会", "朝廷"].sort());
  });

  it("预设覆盖的岗位与默认世界产出的岗位一一对应（无新设、无遗漏）", () => {
    const unitName = new Map(seeded.units.map((unit) => [unit.id, unit.name]));
    const seededKeys = seeded.positions.map((position) => positionKey(unitName.get(position.unitId)!, position.name));
    const presetKeys = POSITION_REFS.map((ref) => positionKey(ref.unit, ref.name));
    expect([...presetKeys].sort()).toEqual([...seededKeys].sort());
    expect(new Set(presetKeys).size).toBe(presetKeys.length);
  });

  it("预设里的每个 positionId 都是默认世界 seedOrgExt 的真实岗位 ID", () => {
    const unitName = new Map(seeded.units.map((unit) => [unit.id, unit.name]));
    for (const ref of POSITION_REFS) {
      const hits = seeded.positions.filter((position) => position.id === ref.id);
      expect(hits, `岗位 ${ref.unit}/${ref.name} 的编写 ID 应能对应上`).toHaveLength(1);
      expect(unitName.get(hits[0]!.unitId)).toBe(ref.unit);
      expect(hits[0]!.name).toBe(ref.name);
    }
    expect(new Set(POSITION_REFS.map((ref) => ref.id)).size).toBe(POSITION_REFS.length);
  });

  it("每个岗位至少有一条常设权力（15 个岗位全都有）", () => {
    const covered = new Set(POWERS.map((power) => power.positionId));
    for (const ref of POSITION_REFS) expect(covered.has(ref.id), `岗位 ${ref.unit}/${ref.name} 未配置权力`).toBe(true);
  });
});

describe("引用完整性：positionId、powerId 都存在", () => {
  it("每条权力的 positionId 都引用本包声明的岗位", () => {
    const positionIds = new Set(POSITION_REFS.map((ref) => ref.id));
    for (const power of POWERS) {
      expect(power.positionId, `权力 ${power.id} 缺少岗位`).toBeTruthy();
      expect(positionIds.has(power.positionId!), `权力 ${power.id} 引用了未知岗位`).toBe(true);
    }
  });

  it("权限 ID 唯一，且每条权力都有依据", () => {
    const ids = POWERS.map((power) => power.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const power of POWERS) {
      expect(power.basis?.trim(), `权力 ${power.id} 缺 basis`).toBeTruthy();
      expect(power.actions.length, `权力 ${power.id} 没有事项`).toBeGreaterThan(0);
    }
  });

  it("事项要求与流程节点引用的 powerId 都存在", () => {
    const powerIds = new Set(POWERS.map((power) => power.id));
    for (const requirement of REQUIREMENTS) {
      for (const role of ["host", "assist", "supervise"] as const) {
        for (const powerId of requirement.roles[role]?.needPowerIds ?? []) {
          expect(powerIds.has(powerId), `事项 ${requirement.action} 的 ${role} 引用未知权力 ${powerId}`).toBe(true);
        }
      }
    }
    for (const flow of FLOW_ROLES) {
      for (const powerId of flow.needPowerIds ?? []) {
        expect(powerIds.has(powerId), `流程节点 ${flow.node} 引用未知权力 ${powerId}`).toBe(true);
      }
    }
  });

  it("事项要求引用的权力确实覆盖该事项（否则权责匹配永远缺项）", () => {
    const byId = new Map(POWERS.map((power) => [power.id, power]));
    for (const requirement of REQUIREMENTS) {
      for (const role of ["host", "assist", "supervise"] as const) {
        const need = requirement.roles[role]?.needPowerIds ?? [];
        expect(need.length, `事项 ${requirement.action} 的 ${role} 没有所需权力`).toBeGreaterThan(0);
        for (const powerId of need) {
          expect(byId.get(powerId)!.actions, `权力 ${powerId} 不含事项 ${requirement.action}`).toContain(requirement.action);
        }
      }
    }
  });
});

describe("枚举与约束：事项类别、流程节点、额度单位、账本", () => {
  it("每个 action 都属于引擎事项类别或流程节点", () => {
    const allowed = new Set<string>([...meta.types, ...FLOW_NODES]);
    for (const power of POWERS) {
      for (const action of power.actions) {
        expect(allowed.has(action), `权力 ${power.id} 用了未知事项/节点 ${action}`).toBe(true);
      }
    }
    for (const requirement of REQUIREMENTS) {
      expect(meta.types, `事项 ${requirement.action} 不是引擎事项类别`).toContain(requirement.action);
    }
    for (const flow of FLOW_ROLES) {
      expect(FLOW_NODES as readonly string[]).toContain(flow.node);
    }
  });

  it("七个引擎事项类别都有主办/协办/督办要求，五个流程节点都有配置", () => {
    expect(REQUIREMENTS.map((requirement) => requirement.action).sort()).toEqual([...meta.types].sort());
    expect(FLOW_ROLES.map((flow) => flow.node).sort()).toEqual([...FLOW_NODES].sort());
    for (const requirement of REQUIREMENTS) {
      for (const role of ["host", "assist", "supervise"] as const) {
        expect(requirement.roles[role], `事项 ${requirement.action} 缺 ${role}`).toBeTruthy();
      }
    }
  });

  it("同一岗位不重复授予同一事项", () => {
    const seen = new Map<string, Set<string>>();
    for (const power of POWERS) {
      const key = power.positionId!;
      const actions = seen.get(key) ?? new Set<string>();
      for (const action of power.actions) {
        expect(actions.has(action), `岗位 ${key} 重复授予事项 ${action}`).toBe(false);
        actions.add(action);
      }
      seen.set(key, actions);
    }
  });

  it("limitUnit 只用 schema 允许的枚举，额度与单位成对出现", () => {
    for (const power of POWERS) {
      if (power.limitUnit !== undefined) expect(LIMIT_UNITS).toContain(power.limitUnit);
      if (power.limitAmount !== undefined) {
        expect(power.limitUnit, `权力 ${power.id} 有额度没有单位`).toBeTruthy();
        expect(power.limitAmount).toBeGreaterThan(0);
      } else {
        expect(power.limitUnit, `权力 ${power.id} 有单位没有额度`).toBeUndefined();
      }
    }
  });

  it("账本只用太仓/内帑/总会", () => {
    for (const power of POWERS) {
      if (power.ledger !== undefined) expect(LEDGERS).toContain(power.ledger);
    }
    // 三个账本在预设里都确实用到了（覆盖内帑/总会，不是只写太仓）。
    expect(new Set(POWERS.map((power) => power.ledger).filter(Boolean))).toEqual(new Set(LEDGERS));
  });

  it("流程：御览由皇上本人，不派给岗位；其余节点有岗位与权力", () => {
    const review = FLOW_ROLES.find((flow) => flow.node === "review")!;
    expect(review.positionIds).toEqual([]);
    for (const node of ["draft", "seal", "dispatch"] as const) {
      const flow = FLOW_ROLES.find((item) => item.node === node)!;
      expect(flow.positionIds.length, `${node} 节点没有岗位`).toBeGreaterThan(0);
      expect(flow.needPowerIds?.length, `${node} 节点没有权力`).toBeGreaterThan(0);
    }
    const handle = FLOW_ROLES.find((flow) => flow.node === "handle")!;
    expect(handle.positionIds.length).toBeGreaterThan(0);
  });
});

describe("组织数据契约与出口", () => {
  it("三张表装进默认世界 ext 后过 readOrgExt 校验", () => {
    const mounted = mountPresetOntoSeed(seeded);
    const parsed = readOrgExt({ org_ext: mounted });
    expect(parsed).not.toBeNull();
    expect(parsed!.powers.length).toBe(POWERS.length);
    expect(parsed!.requirements.length).toBe(REQUIREMENTS.length);
    expect(parsed!.flowRoles.length).toBe(FLOW_ROLES.length);
    // 装载后岗位 powerIds 指向的权力都能在 ext.powers 里找到。
    const powerIds = new Set(parsed!.powers.map((power) => power.id));
    for (const position of parsed!.positions) {
      for (const powerId of position.powerIds ?? []) expect(powerIds.has(powerId)).toBe(true);
    }
  });

  it("PRESET_ID 与总出口一致", () => {
    expect(PRESET_ID).toBe("jiajing-v1");
    expect(JIAJING_PRESET.id).toBe(PRESET_ID);
    expect(JIAJING_PRESET.positions).toBe(POSITION_REFS);
    expect(JIAJING_PRESET.powers).toBe(POWERS);
    expect(JIAJING_PRESET.requirements).toBe(REQUIREMENTS);
    expect(JIAJING_PRESET.flowRoles).toBe(FLOW_ROLES);
  });
});
