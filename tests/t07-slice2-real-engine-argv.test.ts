/**
 * T07 第二切片第四轮 R11：真实冻结 Python（不 mock）对拍 —— 重复旗标的 last-wins 危险。
 *
 * 背景：`sim.py` 的 act 用 Python argparse 解析，**重复旗标取最后一个**：
 *
 *   python3 sim.py --world w.json act --type 拨款 --target 工部 --amount 0.1 --amount 0.05 --actor 张三
 *
 * 真实引擎按 0.05 万两执行；而网页端原先 `flagValue` 取第一个值，预览/确认会显示 0.1。
 * 重复 --type/--target/--actor 同理。R11 在构建器与执行器两侧都用 `parseActArgvStrict`
 * 拒绝这类载荷，本文件用真实引擎证明：
 *
 * 1. 重复 --amount → 日志采用 0.05（证明必须拒绝，否则确认内容与实际执行不一致）；
 * 2. 重复 --type/--target/--actor → 日志体现各取最后一个值；
 * 3. 缺值 / 未知位置参数 → argparse exit 2 且世界文件 hash、目录清单零变化；
 * 4. 合法多旗标 → 真实引擎日志字段与 `parseActArgvStrict` 的 canonical 值一致；
 * 5. 断言 `parseActArgvStrict` / `buildExecutablePayload` 对所有重复负例一律拒绝。
 *
 * 用真实世界（`python3 sim.py init --force`），不手写 world.json，不 mock 任何东西。
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { parseActArgvStrict } from "@/engine-client/argv-whitelist";
import { PlayerFacingError } from "@/lib/api-error";
import { buildExecutablePayload } from "@/lib/workflow/payload";

const repoRoot = process.cwd();
const simPath = path.join(repoRoot, "sim.py");
const sandboxes: string[] = [];

afterAll(() => {
  for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Sandbox {
  dir: string;
  worldPath: string;
  logPath: string;
}

/** 每个用例一个独立临时世界：真实 `python3 sim.py init --force`。 */
function newWorld(): Sandbox {
  const dir = mkdtempSync(path.join(tmpdir(), "xchao-t07-r11-"));
  sandboxes.push(dir);
  const worldPath = path.join(dir, "world.json");
  const init = spawnSync("python3", [simPath, "--world", worldPath, "init", "--force"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (init.status !== 0) throw new Error(`真实引擎 init 失败：${init.stderr}`);
  return { dir, worldPath, logPath: path.join(dir, "log.md") };
}

/** 用真实引擎跑 `act ...`（返回退出码/stdout/stderr）。 */
function runAct(worldPath: string, args: string[]) {
  return spawnSync("python3", [simPath, "--world", worldPath, "act", ...args], {
    cwd: repoRoot,
    encoding: "utf8",
  });
}

function sha256File(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** 目录下全部文件的相对路径清单（用于「argparse 失败零写」断言）。 */
function listTree(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(full).isDirectory()) out.push(...listTree(full, rel));
    else out.push(rel);
  }
  return out.sort();
}

function lastLogLine(logPath: string): string {
  return (
    readFileSync(logPath, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .at(-1) ?? ""
  );
}

/** 我们这一侧的解析结果：必须拒绝重复/畸形。 */
function expectStrictReject(argv: string[]): void {
  expect(() => parseActArgvStrict(argv)).toThrow(PlayerFacingError);
  const built = buildExecutablePayload({ summary: "真实引擎对拍负例", argv });
  expect(built.ok).toBe(false);
  if (!built.ok) expect(built.errorCode).toBe("PAYLOAD_INVALID");
}

// ── 一、重复 --amount：真实引擎 last-wins ────────────────────────────────

describe("R11 · 真实引擎重复 --amount：argparse 取最后一个值（证明 first-wins 预览是危险的）", () => {
  it("--amount 0.1 --amount 0.05 → 日志按 0.05 万两执行；我们的解析/构建器拒绝", () => {
    const { worldPath, logPath } = newWorld();
    const duplicateArgv = [
      "act",
      "--type",
      "拨款",
      "--target",
      "工部",
      "--amount",
      "0.1",
      "--amount",
      "0.05",
      "--actor",
      "张三",
    ];

    const res = runAct(worldPath, duplicateArgv.slice(1));
    expect(res.status).toBe(0);

    const logLine = lastLogLine(logPath);
    // 真实 argparse 的 last-wins：实际按 0.05 万两执行（第一个值 0.1 被覆盖）。
    expect(logLine).toContain("0.05万两");
    expect(logLine).not.toContain("0.1万两");
    expect(logLine).toContain("拨款 工部");
    expect(logLine).toContain("张三");

    // 网页端：预览/确认若取第一个值会写「0.1」，与真实执行 0.05 不一致——
    // 所以严格解析必须在构建/批准/执行前就拒绝，而不是挑一个值解释。
    expectStrictReject(duplicateArgv);
  });
});

// ── 二、重复 --type / --target / --actor：真实引擎各取最后一个 ───────────

describe("R11 · 真实引擎重复 --type/--target/--actor：各取最后一个（日志体现）", () => {
  it("重复 --type 赏赐/拨款 → 日志是「拨款」", () => {
    const { worldPath, logPath } = newWorld();
    const argv = ["act", "--type", "赏赐", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--actor", "张三"];
    const res = runAct(worldPath, argv.slice(1));
    expect(res.status).toBe(0);
    const logLine = lastLogLine(logPath);
    expect(logLine).toContain("拨款 工部 0.1万两（张三）");
    expect(logLine).not.toContain("赏赐");
    expectStrictReject(argv);
  });

  it("重复 --target 工部/户部 → 日志是「户部」", () => {
    const { worldPath, logPath } = newWorld();
    const argv = ["act", "--type", "拨款", "--target", "工部", "--target", "户部", "--amount", "0.1", "--actor", "张三"];
    const res = runAct(worldPath, argv.slice(1));
    expect(res.status).toBe(0);
    const logLine = lastLogLine(logPath);
    expect(logLine).toContain("拨款 户部 0.1万两（张三）");
    expect(logLine).not.toContain("工部");
    expectStrictReject(argv);
  });

  it("重复 --actor 张三/李四 → 日志是「李四」", () => {
    const { worldPath, logPath } = newWorld();
    const argv = ["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--actor", "张三", "--actor", "李四"];
    const res = runAct(worldPath, argv.slice(1));
    expect(res.status).toBe(0);
    const logLine = lastLogLine(logPath);
    expect(logLine).toContain("（李四）");
    expect(logLine).not.toContain("张三");
    expectStrictReject(argv);
  });
});

// ── 三、缺值 / 未知位置参数：argparse exit 2 且世界零写 ──────────────────

describe("R11 · 畸形 act：argparse exit 2 且 world 文件 hash、目录清单零变化", () => {
  it("缺值 / 未知位置参数 → exit 2，世界零写", () => {
    const { dir, worldPath } = newWorld();
    const beforeHash = sha256File(worldPath);
    const beforeFiles = listTree(dir);

    const cases: Array<{ name: string; args: string[]; stderrRe: RegExp }> = [
      { name: "--target 缺值", args: ["--type", "拨款", "--target"], stderrRe: /expected one argument/ },
      {
        name: "未知位置参数",
        args: ["--type", "拨款", "--target", "工部", "--amount", "0.1", "--actor", "张三", "多余"],
        stderrRe: /unrecognized arguments/,
      },
      { name: "--amount 缺值", args: ["--type", "拨款", "--target", "工部", "--amount"], stderrRe: /expected one argument/ },
    ];

    for (const c of cases) {
      const res = runAct(worldPath, c.args);
      expect(res.status, `${c.name} 应被 argparse 拒绝`).toBe(2);
      expect(res.stderr).toMatch(c.stderrRe);
      // 世界/目录零写：argparse 在 Store 之前就退出。
      expect(sha256File(worldPath)).toBe(beforeHash);
      expect(listTree(dir)).toEqual(beforeFiles);
    }

    // 同样的畸形在我们的严格解析里也被拒绝。
    expectStrictReject(["act", "--type", "拨款", "--target"]);
    expectStrictReject(["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--actor", "张三", "多余"]);
  });
});

// ── 四、合法多旗标：真实引擎日志与我们的 canonical 值一致 ────────────────

describe("R11 · 合法多旗标：真实引擎日志字段与 parseActArgvStrict canonical 值一致", () => {
  it("--flag value 与 --flag=value 混用 → 真实引擎按 canonical 值执行", () => {
    const { worldPath, logPath } = newWorld();
    // 前端/旧数据可能混用两种写法；strict 解析归一为 canonical。
    const parsed = parseActArgvStrict([
      "act",
      "--type",
      "拨款",
      "--target=工部",
      "--amount=0.1",
      "--actor",
      "沈清漪",
    ]);
    expect(parsed.argv).toEqual([
      "act",
      "--type",
      "拨款",
      "--target",
      "工部",
      "--amount",
      "0.1",
      "--actor",
      "沈清漪",
    ]);

    // 把 canonical 值交给真实引擎（与执行器同口径）。
    const res = runAct(worldPath, parsed.argv.slice(1));
    expect(res.status).toBe(0);

    const logLine = lastLogLine(logPath);
    const type = parsed.values.get("--type")!;
    const target = parsed.values.get("--target")!;
    const amount = parsed.values.get("--amount")!;
    const actor = parsed.values.get("--actor")!;
    expect(logLine).toContain(`${type} ${target} ${amount}万两（${actor}）`);

    // 结构化 stdout 也印证 type/target/actor 与 canonical 一致。
    const settlement = JSON.parse(res.stdout) as Record<string, any>;
    expect(settlement["旨"]).toBe(`${type}·${target}`);
    expect(settlement["主办"]).toBe(actor);
  });

  it("--text 只出现一次是合法的：真实引擎接受（不做批次控制用途）", () => {
    const { worldPath } = newWorld();
    const parsed = parseActArgvStrict([
      "act",
      "--type",
      "查案",
      "--target",
      "贪墨案",
      "--actor",
      "温若兰",
      "--text",
    ]);
    expect(parsed.text).toBe(true);
    const res = runAct(worldPath, parsed.argv.slice(1));
    expect(res.status).toBe(0);
  });
});

// ── 五、我们的解析/构建器对全部重复负例拒绝 ─────────────────────────────

describe("R11 · parseActArgvStrict / buildExecutablePayload 对全部重复负例一律拒绝", () => {
  const DUPLICATES: string[][] = [
    ["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--amount", "0.05", "--actor", "张三"],
    ["act", "--type", "拨款", "--target", "工部", "--amount=0.1", "--amount=0.05", "--actor", "张三"],
    ["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--amount=0.05", "--actor", "张三"],
    ["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--amount", "0.1", "--actor", "张三"],
    ["act", "--type", "赏赐", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--actor", "张三"],
    ["act", "--type", "拨款", "--target", "工部", "--target", "户部", "--amount", "0.1", "--actor", "张三"],
    ["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--actor", "张三", "--actor", "李四"],
    ["act", "--type", "拨款", "--target", "工部", "--amount", "0.1", "--actor", "张三", "--text", "--text"],
  ];

  it("8 个重复负例全部拒绝", () => {
    for (const argv of DUPLICATES) expectStrictReject(argv);
  });
});
