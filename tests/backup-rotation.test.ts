import { describe, expect, test } from "vitest";

import { mergeBackups, sentBackupPaths, trimForTransport } from "../src/engine-client/run";

/**
 * 备份轮转的三个纯函数（审阅补测）。
 *
 * 这段逻辑是 W1 里最微妙的一处：库里存整目录，但请求体只带 `backups/` 里最新一对
 * （ABM 开着时整目录会超过 Vercel 4.5MB 请求体上限）。它必须同时满足三条，
 * 错一条就会静默毁掉撤销历史，而且不会有任何报错：
 *
 *   1. 没送出去的旧备份要原样留住——否则撤第二步时历史被删光；
 *   2. 送出去那份若被引擎的 undo 删了，就是真删——否则撤销无效，原地打转；
 *   3. 合并后只留 10 份最新（`sim.py:268` 的口径）——否则库里无限增长。
 *
 * 两个前提已对着引擎源码核过：
 *   - 备份文件名以时间戳开头、微秒补零，按名排序即按时间先后（`sim.py:262`）；
 *   - `cmd_undo` 用完会 `os.remove` 掉那一对（`sim.py:cmd_undo`）。
 */

const B = (s: string) => Buffer.from(s);

/** 造一份目录：n 份备份（含同名 npz）+ 若干普通文件 */
function dirWith(n: number, extra: Record<string, string> = {}) {
  const dir: Record<string, Buffer> = {
    "world.json": B("{}"),
    "log.md": B("# log"),
    "abm_state.npz": B("npz-live"),
  };
  for (let i = 1; i <= n; i++) {
    const stamp = `2026102715${String(i).padStart(2, "0")}00000000`;
    dir[`backups/world-${stamp}-t${String(i).padStart(4, "0")}.json`] = B(`bk-${i}`);
    dir[`backups/world-${stamp}-t${String(i).padStart(4, "0")}.npz`] = B(`npz-${i}`);
  }
  for (const [k, v] of Object.entries(extra)) dir[k] = B(v);
  return dir;
}

const backupsIn = (d: Record<string, Buffer>) =>
  Object.keys(d).filter((p) => p.startsWith("backups/") && p.endsWith(".json")).sort();

describe("sentBackupPaths：只认最新那一对", () => {
  test("取最新的 json 及其同名 npz", () => {
    const sent = sentBackupPaths(dirWith(3));
    expect([...sent].sort()).toEqual([
      "backups/world-20261027150300000000-t0003.json",
      "backups/world-20261027150300000000-t0003.npz",
    ]);
  });

  test("没有备份时返回空集", () => {
    expect(sentBackupPaths(dirWith(0)).size).toBe(0);
  });
});

describe("trimForTransport：非 backups 全带，backups 只带最新一对", () => {
  test("十份备份只送出一对，其余文件照带", () => {
    const trimmed = trimForTransport(dirWith(10));
    expect(backupsIn(trimmed)).toEqual(["backups/world-20261027151000000000-t0010.json"]);
    expect(Object.keys(trimmed)).toContain("world.json");
    expect(Object.keys(trimmed)).toContain("log.md");
    expect(Object.keys(trimmed)).toContain("abm_state.npz");
    expect(Object.keys(trimmed)).toContain("backups/world-20261027151000000000-t0010.npz");
  });
});

describe("mergeBackups：三条不变量", () => {
  test("一、没送出去的旧备份原样留住（引擎只看见一份，也不能因此丢历史）", () => {
    const before = dirWith(5);
    // 引擎只收到最新一对，跑完又写了一份新的
    const after = trimForTransport(before);
    after["backups/world-20261027151600000000-t0006.json"] = B("bk-6");
    after["backups/world-20261027151600000000-t0006.npz"] = B("npz-6");

    const merged = mergeBackups(before, after);
    expect(backupsIn(merged)).toHaveLength(6);
    expect(merged["backups/world-20261027150100000000-t0001.json"]).toEqual(B("bk-1"));
  });

  test("二、送出去那份被 undo 删掉，就是真删（否则撤销原地打转）", () => {
    const before = dirWith(3);
    const after = trimForTransport(before);
    // 模拟 cmd_undo：把最新那一对删掉
    delete after["backups/world-20261027150300000000-t0003.json"];
    delete after["backups/world-20261027150300000000-t0003.npz"];

    const merged = mergeBackups(before, after);
    expect(backupsIn(merged)).toEqual([
      "backups/world-20261027150100000000-t0001.json",
      "backups/world-20261027150200000000-t0002.json",
    ]);
    // 下一次撤销会取到 t0002，而不是又取到已经用过的 t0003
    expect([...sentBackupPaths(merged)].some((p) => p.includes("t0002"))).toBe(true);
  });

  test("三、合并后只留 10 份最新，连同名 npz 一起汰", () => {
    const before = dirWith(10);
    const after = trimForTransport(before);
    after["backups/world-20261027151100000000-t0011.json"] = B("bk-11");
    after["backups/world-20261027151100000000-t0011.npz"] = B("npz-11");

    const merged = mergeBackups(before, after);
    expect(backupsIn(merged)).toHaveLength(10);
    // 最旧的那份连同它的 npz 一起被汰掉
    expect(merged["backups/world-20261027150100000000-t0001.json"]).toBeUndefined();
    expect(merged["backups/world-20261027150100000000-t0001.npz"]).toBeUndefined();
    // 新的那份在
    expect(merged["backups/world-20261027151100000000-t0011.json"]).toEqual(B("bk-11"));
  });

  test("连撤三步：每步都能取到正确的那一份，历史不被提前删光", () => {
    let dir = dirWith(5);
    for (const expected of ["t0005", "t0004", "t0003"]) {
      const sent = [...sentBackupPaths(dir)];
      expect(sent.some((p) => p.includes(expected))).toBe(true);

      const after = trimForTransport(dir);
      for (const p of sent) delete after[p]; // 引擎 undo 删掉用过的那一对
      dir = mergeBackups(dir, after);
    }
    expect(backupsIn(dir)).toHaveLength(2);
  });

  test("非 backups 的文件以引擎回传为准（引擎删了就该删）", () => {
    const before = dirWith(1, { "open_cache.json": "{}" });
    const after = trimForTransport(before);
    delete after["open_cache.json"];
    const merged = mergeBackups(before, after);
    expect(merged["open_cache.json"]).toBeUndefined();
  });
});
