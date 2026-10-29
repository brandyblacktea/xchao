import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import { canonicalize, deriveAuthoritySeed } from "@/lib/org/changes/authority-seed";
import type { ChangeOp } from "@/lib/org/changes/classify";

/**
 * F08：正式判定的种子由服务端派生，客户端不能换骰。
 *
 * 复现是 `apply` 直接把 `body.seed` 交给 Python，等于把「反复重掷」开放给调用方。
 * 这组测试钉住四件事：
 * - 同档同动作同 seed（换幂等键/对象键顺序不换）；
 * - 换存档/回合/动作才换；
 * - 客户端 seed 不参与派生（接口层 strict schema 直接拒绝）；
 * - Python 消费同一个服务端 seed 时结果确定。
 */

const ops: ChangeOp[] = [
  { op: "set-authority", field: "piao_posts", value: ["首辅·内阁"] },
];
const base = { saveId: "save-1", worldSeed: 20261021, turn: 7, ops };

describe("服务端种子派生", () => {
  it("同档/同种子/同回合/同动作 → 同 seed", () => {
    expect(deriveAuthoritySeed(base)).toBe(deriveAuthoritySeed({ ...base }));
  });

  it("对象键顺序不影响（规范化后相同）", () => {
    const a: ChangeOp[] = [{ op: "assign", characterId: "c1", positionId: "p1" }];
    const b = [{ positionId: "p1", op: "assign", characterId: "c1" }] as ChangeOp[];
    expect(deriveAuthoritySeed({ ...base, ops: a })).toBe(deriveAuthoritySeed({ ...base, ops: b }));
  });

  it("换存档 / 存档种子 / 回合 / 动作都会换 seed", () => {
    const seed = deriveAuthoritySeed(base);
    expect(deriveAuthoritySeed({ ...base, saveId: "save-2" })).not.toBe(seed);
    expect(deriveAuthoritySeed({ ...base, worldSeed: 1 })).not.toBe(seed);
    expect(deriveAuthoritySeed({ ...base, turn: 8 })).not.toBe(seed);
    expect(deriveAuthoritySeed({ ...base, ops: [{ op: "set-authority", field: "piao_posts", value: ["次辅·内阁"] }] })).not.toBe(seed);
  });

  it("稳定引用变了就换 seed（不是只按字段名）", () => {
    const a: ChangeOp[] = [{ op: "unassign", appointmentId: "a_1" }];
    const b: ChangeOp[] = [{ op: "unassign", appointmentId: "a_2" }];
    expect(deriveAuthoritySeed({ ...base, ops: a })).not.toBe(deriveAuthoritySeed({ ...base, ops: b }));
  });

  it("规范化不改数组顺序（动作顺序属于动作本身）", () => {
    const a: ChangeOp[] = [
      { op: "assign", characterId: "c1", positionId: "p1" },
      { op: "unassign", appointmentId: "a1" },
    ];
    const b = [a[1]!, a[0]!];
    expect(deriveAuthoritySeed({ ...base, ops: a })).not.toBe(deriveAuthoritySeed({ ...base, ops: b }));
  });

  it("canonicalize 递归排序对象键", () => {
    expect(canonicalize({ b: 1, a: { d: 2, c: 3 } })).toEqual({ a: { c: 3, d: 2 }, b: 1 });
  });
});

describe("Python 消费服务端 seed 的结果确定", () => {
  let world: Record<string, unknown>;

  beforeAll(() => {
    const dir = mkdtempSync(path.join(tmpdir(), "xchao-seed-fixture-"));
    const file = path.join(dir, "world.json");
    execFileSync(process.env.PYTHON_BIN ?? "python3", ["sim.py", "--world", file, "init", "--force"], {
      cwd: process.cwd(),
    });
    world = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  }, 30_000);

  it("同一个服务端 seed 连跑两次判定，结果一致", () => {
    const seed = deriveAuthoritySeed({ ...base, saveId: "python-save" });
    const code = [
      "import sys,json",
      `sys.path.insert(0, ${JSON.stringify(path.join(process.cwd(), "api", "org"))})`,
      "import authority_change as m",
      "payload=json.loads(sys.stdin.read())",
      "print(json.dumps(m.op(payload), ensure_ascii=False))",
    ].join("\n");
    const payload = { org_op: "judge", world, field: "piao_posts", actor: "沈清漪", seed };
    const run = (): Record<string, any> =>
      JSON.parse(
        execFileSync(process.env.PYTHON_BIN ?? "python3", ["-c", code], {
          cwd: process.cwd(),
          input: JSON.stringify(payload),
          encoding: "utf8",
          env: { ...process.env, PYTHONHASHSEED: "0", PYTHONIOENCODING: "utf-8" },
        }),
      ) as Record<string, any>;
    const a = run();
    const b = run();
    expect(a.code).toBe(0);
    expect(a.verdict).toEqual(b.verdict);
  }, 20_000);
});
