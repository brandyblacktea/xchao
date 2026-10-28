import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { kindOfArgv } from "@/ai/edict";

/**
 * 起居注索引写入的两条约定。
 *
 * 1. **`seq` 不能用「取最大再 +1」的读-改-写。** 并发下会撞 `(save_id, seq)`
 *    唯一约束，后到的那次直接失败、旬报静默丢失。实测：并发三次，两次报
 *    `Failed query: insert into "event_log"`。W3 时同档结算靠行锁串行所以没露，
 *    W4 有 tick、队列回奏、圣裁多路并发，必须自己扛住。
 * 2. **`kind` 要按真实命令记。** 人事（`roster`）与总会注资（`zh`）都不是旨意，
 *    一律记成 `act` 会让 `save.last_kind` 偏掉——`sim.py:cmd_undo` 用它判
 *    「最近一步是不是空旬」。
 */

const src = (): string => readFileSync(path.join(process.cwd(), "src/ai/edict.ts"), "utf8");

describe("event_log 的 seq 分配", () => {
  it("不再用「先 select max 再 +1」的两步写法", () => {
    const s = src();
    // 取最大值的 select 只能出现在注释里；代码里不该再有 `orderBy(desc(eventLog.seq))`
    expect(s).not.toMatch(/orderBy\(desc\(eventLog\.seq\)\)/);
  });

  it("seq 在插入语句里用子查询算（单语句，缩窄竞态窗口）", () => {
    const s = src();
    expect(s).toMatch(/max\(\$\{eventLog\.seq\}\)/);
  });

  it("叠了唯一约束冲突的重试（23505）", () => {
    const s = src();
    expect(s).toMatch(/23505/);
    expect(s).toMatch(/attempt/);
  });
});

describe("kind 的口径", () => {
  it("submitEdict 不会把所有命令一律记成 act", () => {
    const s = src();
    // 旧的写法是 `argv[0] === "open" ? "open" : "act"`——那会把 roster/zh 都算成旨意
    expect(s).not.toMatch(/const kind = argv\[0\] === "open" \? "open" : "act";/);
    expect(s).toMatch(/head === "act" \? "act" : "admin"/);
  });

  it("kindOfArgv 仍能区分人事/空旬/参数", () => {
    // 直接验行为，不依赖实现细节
    expect(kindOfArgv(["roster", "replace", "a", "b"])).toBe("人事");
    expect(kindOfArgv(["tick", "--slot", "早"])).toBe("空旬");
    expect(kindOfArgv(["act", "--type", "拨款"])).toBe("旨意");
  });
});
