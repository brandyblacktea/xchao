/**
 * 职权判定的服务端种子（审阅 F08）。
 *
 * 客户端不能选种子，否则同一状态下反复换 key 就能重掷，直到拿到想要的结果。
 * 生产种子只由四样东西确定：
 * - 存档 ID；
 * - 存档种子 `world.seed`；
 * - 当前回合；
 * - **规范化后的动作**（稳定的岗位/人物/任职引用都在 `ops` 里）。
 *
 * 同一动作换 `Idempotency-Key` 或刷新页面不会换骰；改了动作/回合/存档才会变。
 * 这里不接收客户端 seed，也不把 UI 杂物（备注、时间戳）算进去。
 */

import { createHash } from "node:crypto";

import type { ChangeOp } from "./classify";

export interface AuthoritySeedInput {
  saveId: string;
  worldSeed: unknown;
  turn: number;
  ops: ChangeOp[];
}

/** 递归排序对象键；数组保持原顺序（执行顺序本身是动作的一部分）。 */
export function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/** 派生判定种子。纯函数：同样输入永远同样输出。 */
export function deriveAuthoritySeed(input: AuthoritySeedInput): string {
  const normalized = canonicalize(input.ops);
  const digest = createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
  return `xchao-org-v1|${input.saveId}|${String(input.worldSeed ?? "")}|${input.turn}|${digest}`;
}
