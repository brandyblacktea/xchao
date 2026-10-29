/**
 * 收件箱文件（`inbox/<姓名>.jsonl`）的读写。
 *
 * 形状必须与引擎 `auto.write_inbox` 一致（`auto.py:325`）：
 * - 文件名是 `<姓名>.jsonl`，一人一个；
 * - 同一 `id` 已在文件里就跳过（引擎的去重口径，也是「重试不重复投递」的保证）；
 * - 每条带 `身份`：`主办` / `协办` / `抄送`。
 */

import type { DirMap } from "@/engine-client/dir";
import type { DeliveryRecord } from "./deliver";

export function appendInbox(dir: DirMap, records: DeliveryRecord[]): void {
  for (const r of records) {
    const groups: [string, "主办" | "协办" | "抄送"][] = [
      [r.to, "主办"],
      ...r.co.map((n): [string, "协办"] => [n, "协办"]),
      ...r.cc.map((n): [string, "抄送"] => [n, "抄送"]),
    ];
    const done = new Set<string>();
    for (const [name, identity] of groups) {
      if (!name || done.has(name)) continue;
      done.add(name);
      const path = `inbox/${name}.jsonl`;
      const existing = dir[path]?.toString("utf8") ?? "";
      // 去重按解析后的 id 比，不按字符串包含（JSON 有无空格不该影响判定）
      const dup = existing
        .split("\n")
        .filter((l) => l.trim())
        .some((l) => {
          try {
            return (JSON.parse(l) as { id?: unknown }).id === r.id;
          } catch {
            return false;
          }
        });
      if (dup) continue;
      const line = JSON.stringify({ ...r, resolved: undefined, 身份: identity });
      dir[path] = Buffer.from(existing + line + "\n", "utf8");
    }
  }
}

/** 供测试用：读某个人的收件箱（不写档）。 */
export function readInbox(dir: DirMap, name: string): Record<string, unknown>[] {
  const raw = dir[`inbox/${name}.jsonl`];
  if (!raw) return [];
  return raw
    .toString("utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}
