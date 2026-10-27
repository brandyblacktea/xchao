import type { components } from "@/types/api";

/**
 * 结构化旨意 → `sim.py act` 的 argv。
 *
 * **顺序固定、原样字符串**：`--amount` 参与种子计算（`30万` 与 `30` 不是一回事），
 * 所以既不改写也不格式化。argv 交给子进程原样转发，`sim.py` 自己按 `sys.argv` 解析。
 */

export type Action = components["schemas"]["Action"];

const ORDER: { key: keyof Action; flag: string }[] = [
  { key: "type", flag: "--type" },
  { key: "target", flag: "--target" },
  { key: "amount", flag: "--amount" },
  { key: "actor", flag: "--actor" },
  { key: "src", flag: "--src" },
  { key: "need", flag: "--need" },
  { key: "level", flag: "--level" },
  { key: "mode", flag: "--mode" },
  { key: "post", flag: "--post" },
  { key: "faction", flag: "--faction" },
  { key: "grain", flag: "--grain" },
  { key: "troops", flag: "--troops" },
  { key: "on_done", flag: "--on-done" },
  { key: "from", flag: "--from" },
  { key: "note", flag: "--note" },
];

export function actArgv(action: Action): string[] {
  if (!action?.type) throw new Error("旨意缺少 type");
  const argv = ["act"];
  for (const { key, flag } of ORDER) {
    const value = action[key];
    if (value === undefined || value === null || value === "") continue;
    argv.push(flag, String(value));
  }
  return argv;
}
