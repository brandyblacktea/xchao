/**
 * W1 验收：工单 §4「验收」五条，逐条自测。
 *
 * 用法（先建一份临时库，别用开发库，免得把试玩档搅了）：
 *
 *   PGLITE_DIR=/tmp/xchao-accept npm run db:local
 *   ENGINE_BASE_URL=https://xchao-engine.vercel.app \
 *   ENGINE_TOKEN=… PGLITE_DIR=/tmp/xchao-accept npx tsx scripts/acceptance-w1.ts
 *
 * 不设 `ENGINE_BASE_URL` 时会走本地子进程，那是「本地对本地」，对拍不算数——
 * 脚本会把这个情况显式标出来。
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { DEFAULT_USER_ID } from "../src/auth/user";
import { callEngine, engineTransport, type EngineFiles } from "../src/engine-client/client";
import { loadDir, payloadToDir } from "../src/engine-client/dir";
import { runInSave, withIdempotency } from "../src/engine-client/run";
import { createSave, exportWorldText, importWorld } from "../src/engine-client/saves";

const rows: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  rows.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const sha = (buf: Buffer | undefined): string =>
  buf ? createHash("sha256").update(buf).digest("hex") : "∅";

async function readDir(dir: string): Promise<EngineFiles> {
  const out: EngineFiles = {};
  const walk = async (cur: string): Promise<void> => {
    for (const entry of await fs.readdir(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) {
        const rel = path.relative(dir, full).split(path.sep).join("/");
        out[rel] = (await fs.readFile(full)).toString("base64");
      }
    }
  };
  await walk(dir);
  return out;
}

/** 本地直接跑：与线上函数同一套环境变量，否则对拍会因哈希随机化假失败。 */
async function runDirect(dir: string, argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONHASHSEED: "0",
    TZ: "Asia/Shanghai",
    PYTHONIOENCODING: "utf-8",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  delete env.DATABASE_URL;
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.PYTHON_BIN ?? "python3", [
      path.join(process.cwd(), "sim.py"),
      "--world",
      path.join(dir, "world.json"),
      ...argv,
    ], { cwd: dir, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

// ── 验收一：同一串命令，直接跑 vs 经函数跑，world.json / log.md 逐字节相同 ──

const SCRIPT: string[][] = [
  ["status"],
  ["act", "--type", "拨款", "--target", "E04", "--amount", "30", "--actor", "秦惊鸿"],
  ["act", "--type", "查案", "--target", "E01", "--actor", "温若兰", "--note", "速查"],
  ["event", "--seed", "7"],
  ["month"],
  ["act", "--type", "出兵", "--target", "北虏", "--troops", "99", "--actor", "秦惊鸿"],
  ["act", "--type", "赈灾", "--target", "江南", "--amount", "5", "--actor", "顾惜珠"],
  ["act", "--type", "任免", "--target", "林婉清", "--mode", "任", "--post", "掌印", "--actor", "沈清漪"],
  ["undo"],
  ["status"],
];

async function acceptanceParity(): Promise<void> {
  if (engineTransport() === "local") {
    console.log("SKIP  验收一 · 对拍（没配 ENGINE_BASE_URL：本地对本地不算对拍）");
    return;
  }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "xchao-parity-"));
  const direct = path.join(root, "direct");
  await fs.mkdir(direct);

  const init = await runDirect(direct, ["init"]);
  if (init.code !== 0) {
    check("验收一 · 对拍（10 条命令）", false, "本地 init 失败：" + init.stderr.slice(0, 120));
    return;
  }

  let remoteFiles = await readDir(direct);
  let diffs: string[] = [];

  for (const argv of SCRIPT) {
    const before = await fs.readdir(direct).catch(() => [] as string[]);
    const d = await runDirect(direct, argv);
    const dWorld = await fs.readFile(path.join(direct, "world.json")).catch(() => undefined);
    const dLog = await fs.readFile(path.join(direct, "log.md")).catch(() => undefined);

    const r = await callEngine({ argv, files: remoteFiles });
    if (!r.files) {
      diffs.push(`${argv[0]}：函数没有回传目录`);
      continue;
    }
    remoteFiles = r.files;
    const rDir = payloadToDir(r.files);

    const tag = argv.slice(0, 3).join(" ");
    if (d.code !== r.code) diffs.push(`${tag}：退出码 ${d.code} ≠ ${r.code}`);
    if (d.stdout !== r.stdout) diffs.push(`${tag}：stdout 不同`);
    if (sha(dWorld) !== sha(rDir["world.json"])) diffs.push(`${tag}：world.json 不同`);
    if (sha(dLog) !== sha(rDir["log.md"])) diffs.push(`${tag}：log.md 不同`);
    void before;
  }

  check(
    `验收一 · 对拍（${SCRIPT.length} 条命令，${engineTransport()} 传输）`,
    diffs.length === 0,
    diffs.length === 0 ? "world.json / log.md / stdout / 退出码全同" : diffs.slice(0, 3).join("；"),
  );
  await fs.rm(root, { recursive: true, force: true });
}

// ── 验收二：导入 world.json 后立即导出，sha256 一致 ──

async function acceptanceRoundtrip(): Promise<void> {
  const sample = await fs.readFile(path.join(process.cwd(), "ref", "live_world.json"));
  const imported = await importWorld(DEFAULT_USER_ID, "往返测试", sample);
  const exported = await exportWorldText(imported.id);
  const same = exported !== null && sha(Buffer.from(exported)) === sha(sample);
  check(
    "验收二 · 导入 → 导出 sha256 一致",
    same,
    same ? `${sample.length} 字节` : `原 ${sha(sample).slice(0, 12)} / 出 ${sha(Buffer.from(exported ?? "")).slice(0, 12)}`,
  );
}

// ── 验收三：同一 Idempotency-Key 提交两次，只推进一旬 ──

async function acceptanceIdempotency(): Promise<void> {
  const created = await createSave(DEFAULT_USER_ID, { name: "幂等测试" });
  const turnOf = async (): Promise<number> => {
    const dir = await loadDir((await import("../src/db")).getDb(), created.id);
    return (JSON.parse(dir["world.json"]!.toString("utf8")) as { turn: number }).turn;
  };

  const argv = ["act", "--type", "拨款", "--target", "E04", "--amount", "30", "--actor", "秦惊鸿"];
  const key = "accept-idem-" + Date.now();

  const first = await withIdempotency(key, DEFAULT_USER_ID, () => runInSave({ saveId: created.id, argv, kind: "act" }));
  const second = await withIdempotency(key, DEFAULT_USER_ID, () => runInSave({ saveId: created.id, argv, kind: "act" }));
  const turn = await turnOf();

  check(
    "验收三 · 同 key 两次只推一旬",
    turn === 1 && second.replayed && !first.replayed,
    `回合=${turn}（应为 1），第二次 replayed=${second.replayed}`,
  );
}

// ── 验收四：并发两个下旨请求，结果等于串行 ──

async function acceptanceConcurrency(): Promise<void> {
  const created = await createSave(DEFAULT_USER_ID, { name: "并发测试" });
  const { getDb } = await import("../src/db");
  const argvA = ["act", "--type", "拨款", "--target", "E05", "--amount", "10", "--actor", "顾惜珠"];
  const argvB = ["act", "--type", "查案", "--target", "E02", "--actor", "温若兰"];

  const [a, b] = await Promise.all([
    runInSave({ saveId: created.id, argv: argvA, kind: "act" }),
    runInSave({ saveId: created.id, argv: argvB, kind: "act" }),
  ]);

  const dir = await loadDir(getDb(), created.id);
  const world = JSON.parse(dir["world.json"]!.toString("utf8")) as { turn: number };
  const logLines = dir["log.md"]!.toString("utf8").split("\n").filter((l) => l.startsWith("- R")).length;
  const versions = [a.version, b.version].sort((x, y) => x - y);
  const [v0, v1] = [versions[0] ?? -1, versions[1] ?? -2];

  check(
    "验收四 · 并发两旨等于串行（行锁）",
    world.turn === 2 && logLines === 2 && v1 === v0 + 1,
    `回合=${world.turn}（应 2）、起居注 ${logLines} 行、版本 ${versions.join("→")}`,
  );
}

// ── 验收五：报错用例退出码正确，且存档与起居注未被改动 ──

async function acceptanceErrorPath(): Promise<void> {
  const created = await createSave(DEFAULT_USER_ID, { name: "报错测试" });
  const { getDb } = await import("../src/db");
  const before = await loadDir(getDb(), created.id);
  const out = await runInSave({
    saveId: created.id,
    argv: ["act", "--type", "拨款", "--target", "E99", "--amount", "5", "--actor", "顾惜珠"],
    kind: "act",
  });
  const after = await loadDir(getDb(), created.id);

  const unchanged =
    sha(before["world.json"]) === sha(after["world.json"]) &&
    sha(before["log.md"]) === sha(after["log.md"]) &&
    Object.keys(before).length === Object.keys(after).length;

  check(
    "验收五 · --target E99：退出码正确且未动存档",
    out.code === 1 && !out.persisted && unchanged,
    `退出码=${out.code}（引擎对未知事项给 1）、落库=${out.persisted}、目录未变=${unchanged}`,
  );
}

// ── 附：numpy 包体与 abm 3 旬耗时（W1 要「实测一次」） ──

async function reportFootprint(): Promise<void> {
  const base = (process.env.ENGINE_BASE_URL ?? "").replace(/\/+$/, "");
  if (!base) {
    console.log("SKIP  附 · numpy 包体（没配 ENGINE_BASE_URL，量的是本地进程，没有意义）");
    return;
  }
  const res = await fetch(`${base}/api/engine`, {
    headers: { authorization: `Bearer ${process.env.ENGINE_TOKEN ?? ""}` },
  });
  const diag = (await res.json()) as {
    python: string;
    numpy: string;
    numpyBytes: number;
    functionBytes: number;
    limitBytes: number;
  };
  const mb = (n: number) => (n / 1048576).toFixed(1) + "MB";
  console.log(
    `INFO  附 · 函数体积 ${mb(diag.functionBytes)} / 上限 ${mb(diag.limitBytes)}（numpy ${diag.numpy} 占 ${mb(diag.numpyBytes)}，Python ${diag.python}）`,
  );

  // abm on 之后连推 3 旬，记冷启动与每旬耗时
  const created = await createSave(DEFAULT_USER_ID, { name: "ABM 计时" });
  const timings: number[] = [];
  const steps: string[][] = [
    ["abm", "on"],
    ["auto", "on", "--by", "皇上"], // 空旬推进要先开自动推进，否则 tick 一律以 3 拒办
    // `--slot` 只收日期（`auto.py:697`），三槽制要先把 cadence 设成 slots（W4 的事）
    ["tick", "--slot", "2026-01-05"],
    ["tick", "--slot", "2026-01-06"],
    ["tick", "--slot", "2026-01-07"],
  ];
  for (const argv of steps) {
    const t0 = Date.now();
    const out = await runInSave({ saveId: created.id, argv, kind: "act" });
    const ms = Date.now() - t0;
    timings.push(ms);
    if (out.code !== 0) {
      console.log(`WARN  附 · ${argv.join(" ")} 退出码 ${out.code}：${(out.stdout || out.stderr).trim().split("\n")[0]}`);
      break;
    }
  }
  console.log(`INFO  附 · abm on + 3 旬：${timings.join("ms / ")}ms（首步含冷启动）`);
}

// ── main ──

console.log(`传输：${engineTransport()}${process.env.ENGINE_BASE_URL ? "（" + process.env.ENGINE_BASE_URL + "）" : "（本地子进程）"}`);
console.log("");

await acceptanceParity();
await acceptanceRoundtrip();
await acceptanceIdempotency();
await acceptanceConcurrency();
await acceptanceErrorPath();
await reportFootprint();

const failed = rows.filter((r) => !r.ok);
console.log("");
console.log(`${rows.length - failed.length}/${rows.length} 通过`);
process.exit(failed.length === 0 ? 0 : 1);
