#!/usr/bin/env tsx
/**
 * T01 真实 PostgreSQL 并发检查（PGlite 是单连接，验证不了行锁与并发回放）。
 *
 * 验的是本任务修的两件与事务/并发直接相关的事：
 *
 * 1. **撤销后原键重放**：动作 → undo → 同键同载荷重放，必须拿到 `voided`
 *    而不是「已生效」，且**不重新执行**（世界与版本都不再前进）。
 *    这里用两条独立连接，确保判据是在真实并发语义下成立的，而不是同事务的巧合。
 * 2. **并发同键只结算一次**：两个连接同时用同一个 Idempotency-Key 提交同一载荷，
 *    只能有一份生效；另一份要么回放、要么被 pending/冲突拒绝，都不得双写。
 *
 * 前置（独立本机库，连生产库会被脚本拒绝）：
 *
 *   DATABASE_URL=postgres://xchao:xchao@127.0.0.1:5432/xchao_t01 npm run db:migrate
 *   DATABASE_URL=postgres://xchao:xchao@127.0.0.1:5432/xchao_t01 npx tsx scripts/check-t01-postgres.ts
 *
 * 退出码：0 全过；1 有失败；没配 DATABASE_URL 时显式 SKIP 并说明原因。
 */
import { eq } from "drizzle-orm";
import postgres from "postgres";

import { getDb } from "../src/db";
import { appUser, idempotency, save } from "../src/db/schema";
import { loadDir, writeDir } from "../src/engine-client/dir";

const rows: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  rows.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}
function skip(name: string, why: string): void {
  rows.push({ name, ok: true, detail: "SKIP" });
  console.log(`SKIP  ${name}  — ${why}`);
}

const url = process.env.DATABASE_URL ?? "";
if (!url) {
  skip("T01 真实 PostgreSQL 并发检查", "未配 DATABASE_URL（本机独立库）");
  process.exit(0);
}
const host = new URL(url).hostname;
if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) {
  console.log(`FAIL  拒绝对非本机数据库跑检查  — 主机为 ${host}`);
  process.exit(1);
}

// 应用路由要 mock 登录与元数据；这里直接调纯逻辑 + 真实事务，避免把 HTTP 层也搬进来
const { applyChanges } = await import("../src/lib/org/changes/apply");
const { seedOrgExt } = await import("../src/lib/org/seed");
const { projectToLegacyRoster } = await import("../src/lib/org/projection");
const { buildReceipt, judgeReplay, readReceipt } = await import("../src/lib/org/changes/receipt");
const { orgAnchor, sameAnchor } = await import("../src/lib/org/changes/anchor");
const { readAction } = await import("../src/lib/org/changes/undo-ledger");

const db = getDb();
const [user] = await db
  .insert(appUser)
  .values({ email: `t01-pg-${Date.now()}@test.invalid` })
  .returning();

const roster = [
  { name: "沈清漪", post: "首辅·内阁", org: "朝廷", fac: "neige", fen: "票拟" },
  { name: "秦惊鸿", post: "兵部", org: "朝廷", fac: "neige", fen: "戎政" },
];

/** 用引擎造一份真 world（与集成测试同一手法）。 */
async function makeWorld(): Promise<Record<string, any>> {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const dir = mkdtempSync(path.join(tmpdir(), "xchao-t01pg-"));
  const file = path.join(dir, "world.json");
  execFileSync(process.env.PYTHON_BIN ?? "python3", ["sim.py", "--world", file, "init", "--force"], {
    cwd: process.cwd(),
    // 只给运行必需项（本 PR 不含 PR B 的子进程白名单模块，避免两个 PR 互相依赖）
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      PYTHONHASHSEED: "0",
      TZ: "Asia/Shanghai",
    } as unknown as NodeJS.ProcessEnv,
  });
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;
}

async function makeSave(label: string): Promise<{ id: string; ext: any; world: Record<string, any> }> {
  const [row] = await db
    .insert(save)
    .values({ userId: user!.id, name: label, rulesVersion: "t01-pg", version: 1 })
    .returning();
  const world = await makeWorld();
  world.roster = roster;
  const ext = seedOrgExt(row!.id, roster).ext;
  world.org_ext = ext;
  await db.transaction((tx) =>
    writeDir(tx, row!.id, {
      "world.json": Buffer.from(JSON.stringify(world)),
      "log.md": Buffer.from("原日志\n"),
    }),
  );
  return { id: row!.id, ext, world };
}

/** 一次「微调」写入：与 apply 路由同一条纯函数路径。 */
async function applyTweak(
  id: string,
  ops: any[],
  revision: number,
): Promise<{ applied: boolean; world: Record<string, any>; ext: any }> {
  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(save).where(eq(save.id, id)).for("update").limit(1);
    const files = await loadDir(tx, id);
    const world = JSON.parse(files["world.json"]!.toString("utf8")) as Record<string, any>;
    const turn = Number(world.turn ?? 0);
    const ext = world.org_ext;
    if (ext.revision !== revision) throw new Error("版本冲突");
    const outcome = applyChanges(ext, ops, null, turn, { ext, turn });
    if (outcome.rejected.length) throw new Error(outcome.rejected.map((r) => r.reason).join("；"));
    const projection = projectToLegacyRoster(outcome.ext, turn, (n) =>
      roster.find((r) => r.name === n)?.fac);
    const nextWorld: Record<string, any> = { ...world, org_ext: outcome.ext };
    if (projection.pending.length === 0) {
      nextWorld.roster = projection.roster.map((r) => ({ name: r.name, post: r.post, fac: r.fac, org: r.org, fen: r.fen }));
    }
    // 与 apply 路由同一条落库路径：commit_no_advance 留备份 + 写起居注，
    // 这样后面的 `undo` 才有备份可回退（否则验的就不是真实的撤销语义）。
    const { commitNoAdvance } = await import("../src/lib/org/changes/settle");
    const { dirToPayload, payloadToDir } = await import("../src/engine-client/dir");
    const { trimForTransport } = await import("../src/engine-client/run");
    const committed = await commitNoAdvance({
      files: dirToPayload(trimForTransport(files)),
      world: nextWorld,
      logLine: `- R${turn} ${String(world.date ?? "")}｜组织变更：职权 roster.fen`,
    });
    if (committed.code !== 0 || !committed.files) throw new Error(committed.stderr || "commit 失败");
    const { mergeBackups } = await import("../src/engine-client/run");
    const afterDir = mergeBackups(files, payloadToDir(committed.files));
    afterDir["world.json"] = Buffer.from(JSON.stringify(committed.world ?? nextWorld, null, 1), "utf8");
    await writeDir(tx, id, afterDir);
    await tx.update(save).set({ version: current!.version + 1 }).where(eq(save.id, id));
    return { applied: outcome.applied, world: committed.world ?? nextWorld, ext: outcome.ext };
  });
}

try {
  // ── 1. 撤销后原键重放：世界正好回到动作之前 → voided ──
  {
    const f = await makeSave("T01 PG 撤销回放");
    const ops = [{ op: "set-authority", field: "roster.fen", value: { name: "秦惊鸿", value: "PG 验收分管" } }];
    const before = JSON.parse((await loadDir(db, f.id))["world.json"]!.toString("utf8"));
    const after = await applyTweak(f.id, ops, f.ext.revision);
    const receipt = buildReceipt({
      worldBefore: before, worldAfter: after.world,
      turnBefore: Number(before.turn), turnAfter: Number(after.world.turn),
    });
    check("分管写入权威任职", after.ext.appointments.some((a: any) => a.fen === "PG 验收分管"));

    // 真 undo：直接用引擎把最新备份恢复回去（与 /undo 路由同一条路径）
    const { runInSave } = await import("../src/engine-client/run");
    const undone = await runInSave({ saveId: f.id, argv: ["undo"], kind: "admin" });
    check("undo 成功", undone.code === 0, `code=${undone.code}`);

    const nowWorld = JSON.parse((await loadDir(db, f.id))["world.json"]!.toString("utf8"));
    const nowAnchor = orgAnchor(nowWorld);
    const verdict = judgeReplay({
      receipt: readReceipt(receipt), orgAnchorBefore: orgAnchor(before),
      nowWorld, nowOrgAnchor: nowAnchor, sameOrgAnchor: sameAnchor,
    });
    check("撤销后回放判为 voided（不是「已生效」）", verdict.voided, verdict.reason ?? "");
    check("不据 save.version 推断（版本推进过，判据仍看世界）", undone.version !== 1, `version=${undone.version}`);
  }

  // ── 1b. 派单撤销：org_ext 完全没变，也必须判出 voided（B3 的核心） ──
  {
    const f = await makeSave("T01 PG 派单撤销");
    const { execFileSync } = await import("node:child_process");
    const auto = JSON.parse(execFileSync(process.env.PYTHON_BIN ?? "python3",
      ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], { encoding: "utf8" }));
    // 把 auto 段写进 world（派单要求自动推进结构存在）
    await db.transaction(async (tx) => {
      const files = await loadDir(tx, f.id);
      const w = JSON.parse(files["world.json"]!.toString("utf8")) as Record<string, any>;
      w.auto = auto;
      await writeDir(tx, f.id, { ...files, "world.json": Buffer.from(JSON.stringify(w)) });
    });

    const { dispatchInSave } = await import("../src/engine-client/dispatch");
    const before = JSON.parse((await loadDir(db, f.id))["world.json"]!.toString("utf8"));
    const first = await dispatchInSave({ saveId: f.id, mode: "event", seed: 4, userId: user!.id });
    check("派单真的落库", first.persisted && first.code === 0, `code=${first.code}`);

    const { runInSave } = await import("../src/engine-client/run");
    const undone = await runInSave({ saveId: f.id, argv: ["undo"], kind: "admin" });
    check("派单后 undo 成功", undone.code === 0, `code=${undone.code}`);

    const after = JSON.parse((await loadDir(db, f.id))["world.json"]!.toString("utf8"));
    // 关键前提：撤销之后组织一字未变（原判据因此看不见）
    check("撤销派单不改 org_ext", JSON.stringify(after.org_ext) === JSON.stringify(before.org_ext));

    const verdict = judgeReplay({
      receipt: readReceipt(first.receipt), orgAnchorBefore: first.org_anchor,
      nowWorld: after, nowOrgAnchor: orgAnchor(after), sameOrgAnchor: sameAnchor,
    });
    check("组织未变也判出派单已撤销", verdict.voided, verdict.reason ?? "");
  }


  // ── 1c. 连续两次撤销：按实际备份来源逐笔失效（A-2） ──
  {
    const f = await makeSave("T01 PG 连续撤销");
    const { execFileSync } = await import("node:child_process");
    const auto = JSON.parse(execFileSync(process.env.PYTHON_BIN ?? "python3",
      ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], { encoding: "utf8" }));
    await db.transaction(async (tx) => {
      const files = await loadDir(tx, f.id);
      const w = JSON.parse(files["world.json"]!.toString("utf8")) as Record<string, any>;
      w.auto = auto;
      await writeDir(tx, f.id, { ...files, "world.json": Buffer.from(JSON.stringify(w)) });
    });

    const { dispatchInSave } = await import("../src/engine-client/dispatch");
    const { runInSave } = await import("../src/engine-client/run");
    const a = await dispatchInSave({ saveId: f.id, mode: "event", seed: 4, userId: user!.id });
    const b = await dispatchInSave({ saveId: f.id, mode: "event", seed: 20, userId: user!.id });
    check("连续撤销前置：两笔派单都落库", a.persisted && b.persisted, `a=${a.code} b=${b.code}`);

    const undo1 = await runInSave({ saveId: f.id, userId: user!.id, argv: ["undo"], kind: "admin" });
    const undo2 = await runInSave({ saveId: f.id, userId: user!.id, argv: ["undo"], kind: "admin" });
    check("连续两次 undo 都成功", undo1.code === 0 && undo2.code === 0, `code=${undo1.code}/${undo2.code}`);
    check("第二次 undo 不再误查第一次 undo 的版本",
      (await readAction(db, f.id, a.ledgerVersion!, user!.id))?.voided === true
      && (await readAction(db, f.id, b.ledgerVersion!, user!.id))?.voided === true);
  }

  // ── 1d. 旧原始键预检：只读拒办，不撤、不写、不消耗备份（A-3） ──
  {
    const f = await makeSave("T01 PG 旧键预检");
    const { execFileSync } = await import("node:child_process");
    const auto = JSON.parse(execFileSync(process.env.PYTHON_BIN ?? "python3",
      ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], { encoding: "utf8" }));
    await db.transaction(async (tx) => {
      const files = await loadDir(tx, f.id);
      const w = JSON.parse(files["world.json"]!.toString("utf8")) as Record<string, any>;
      w.auto = auto;
      await writeDir(tx, f.id, { ...files, "world.json": Buffer.from(JSON.stringify(w)) });
    });
    const { dispatchInSave } = await import("../src/engine-client/dispatch");
    await dispatchInSave({ saveId: f.id, mode: "event", seed: 4, userId: user!.id });
    await dispatchInSave({ saveId: f.id, mode: "event", seed: 20, userId: user!.id });

    const oldKey = `pg-legacy-undo-${Date.now()}`;
    const { runInSave, withIdempotency, claimLegacyUndoBoundary, scopedIdempotencyKey } =
      await import("../src/engine-client/run");
    const old = await withIdempotency(oldKey, user!.id, async () => {
      const out = await runInSave({ saveId: f.id, argv: ["undo"], kind: "admin" });
      return {
        code: out.code, stdout: out.stdout, stderr: out.stderr,
        version: out.version, persisted: out.persisted, ms: out.ms,
      };
    });
    check("旧生产原始键 undo 成功", old.value.code === 0, `code=${old.value.code}`);

    const before = await loadDir(db, f.id);
    const beforeVersion = (await db.select().from(save).where(eq(save.id, f.id)))[0]!.version;
    let kind = "";
    await db.transaction(async (tx) => {
      const scopedKey = scopedIdempotencyKey("undo", user!.id, f.id, oldKey);
      const claim = await claimLegacyUndoBoundary(tx, user!.id, oldKey, scopedKey);
      kind = claim.blocker?.kind ?? "";
    });
    const after = await loadDir(db, f.id);
    const afterVersion = (await db.select().from(save).where(eq(save.id, f.id)))[0]!.version;
    const scoped = scopedIdempotencyKey("undo", user!.id, f.id, oldKey);
    const scopedRow = await db.select().from(idempotency).where(eq(idempotency.key, scoped));
    const beforeBackups = Object.keys(before).filter((p) => p.startsWith("backups/")).length;
    const afterBackups = Object.keys(after).filter((p) => p.startsWith("backups/")).length;
    check("旧原始键被判为无法归属本档", kind === "undo-unbound", `kind=${kind}`);
    check("旧键预检不改世界/版本/备份",
      after["world.json"]!.equals(before["world.json"]!)
      && afterVersion === beforeVersion && afterBackups === beforeBackups,
      `version ${beforeVersion}→${afterVersion}，备份 ${beforeBackups}→${afterBackups}`);
    check("旧键预检不创建 scoped pending", scopedRow.length === 0);
  }

  // ── 1e. 新版同一 scoped undo 键并发：只撤一次 ──
  {
    const f = await makeSave("T01 PG undo 同键并发");
    const { execFileSync } = await import("node:child_process");
    const auto = JSON.parse(execFileSync(process.env.PYTHON_BIN ?? "python3",
      ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], { encoding: "utf8" }));
    await db.transaction(async (tx) => {
      const files = await loadDir(tx, f.id);
      const w = JSON.parse(files["world.json"]!.toString("utf8")) as Record<string, any>;
      w.auto = auto;
      await writeDir(tx, f.id, { ...files, "world.json": Buffer.from(JSON.stringify(w)) });
    });
    const { dispatchInSave } = await import("../src/engine-client/dispatch");
    await dispatchInSave({ saveId: f.id, mode: "event", seed: 4, userId: user!.id });
    await dispatchInSave({ saveId: f.id, mode: "event", seed: 20, userId: user!.id });

    const { runInSaveTx, scopedIdempotencyKey, withIdempotencyTx } = await import("../src/engine-client/run");
    const key = scopedIdempotencyKey("undo", user!.id, f.id, `pg-undo-same-${Date.now()}`);
    const before = await loadDir(db, f.id);
    const beforeVersion = (await db.select().from(save).where(eq(save.id, f.id)))[0]!.version;
    const run = () => db.transaction((tx) =>
      withIdempotencyTx(tx, key, user!.id, async () => {
        const out = await runInSaveTx(tx, { saveId: f.id, userId: user!.id, argv: ["undo"], kind: "admin" });
        return { code: out.code, version: out.version, persisted: out.persisted };
      }, "same-payload"),
    );
    const settled = await Promise.allSettled([run(), run()]);
    const fulfilled = settled.filter((r) => r.status === "fulfilled") as PromiseFulfilledResult<{ value: { code: number } }>[];
    const after = await loadDir(db, f.id);
    const afterVersion = (await db.select().from(save).where(eq(save.id, f.id)))[0]!.version;
    const beforeBackups = Object.keys(before).filter((p) => p.startsWith("backups/")).length;
    const afterBackups = Object.keys(after).filter((p) => p.startsWith("backups/")).length;
    check("同 scoped undo 键并发都得到可用结果", fulfilled.length >= 1, `fulfilled=${fulfilled.length}`);
    check("同 scoped undo 键并发只撤一次",
      afterVersion === beforeVersion + 1 && afterBackups === beforeBackups - 1,
      `version ${beforeVersion}→${afterVersion}，备份 ${beforeBackups}→${afterBackups}`);
  }

  // ── 1f. undo 失败回滚：无备份时不改世界/版本/台账 ──
  {
    const f = await makeSave("T01 PG undo 失败回滚");
    const before = await loadDir(db, f.id);
    const beforeVersion = (await db.select().from(save).where(eq(save.id, f.id)))[0]!.version;
    const { runInSave } = await import("../src/engine-client/run");
    const out = await runInSave({ saveId: f.id, userId: user!.id, argv: ["undo"], kind: "admin" });
    const after = await loadDir(db, f.id);
    const afterVersion = (await db.select().from(save).where(eq(save.id, f.id)))[0]!.version;
    check("无备份 undo 失败且不落库", out.code === 1 && out.persisted === false, `code=${out.code}`);
    check("undo 失败世界/版本不变",
      after["world.json"]!.equals(before["world.json"]!) && afterVersion === beforeVersion,
      `version ${beforeVersion}→${afterVersion}`);
  }

  // ── 1g. A-4 发布交错：新版完成后旧入口恢复必须回放，不再撤销（真实 PG） ──
  {
    const f = await makeSave("T01 PG 发布交错回放");
    const { execFileSync } = await import("node:child_process");
    const auto = JSON.parse(execFileSync(process.env.PYTHON_BIN ?? "python3",
      ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], { encoding: "utf8" }));
    await db.transaction(async (tx) => {
      const files = await loadDir(tx, f.id);
      const w = JSON.parse(files["world.json"]!.toString("utf8")) as Record<string, any>;
      w.auto = auto;
      await writeDir(tx, f.id, { ...files, "world.json": Buffer.from(JSON.stringify(w)) });
    });
    const { dispatchInSave } = await import("../src/engine-client/dispatch");
    await dispatchInSave({ saveId: f.id, mode: "event", seed: 4, userId: user!.id });
    await dispatchInSave({ saveId: f.id, mode: "event", seed: 20, userId: user!.id });
    const {
      claimLegacyUndoBoundary, completeLegacyUndoBoundary, scopedIdempotencyKey,
      withIdempotencyTx, runInSaveTx, withIdempotency,
    } = await import("../src/engine-client/run");

    const rawKey = `pg-crossdeploy-${Date.now()}`;
    const scopedKey = scopedIdempotencyKey("undo", user!.id, f.id, rawKey);
    const beforeVersion = (await db.select().from(save).where(eq(save.id, f.id)))[0]!.version;
    const beforeFiles = await loadDir(db, f.id);
    const newer = await db.transaction(async (tx) => {
      const boundary = await claimLegacyUndoBoundary(tx, user!.id, rawKey, scopedKey);
      if (boundary.blocker) throw new Error(boundary.blocker.kind);
      const out = await withIdempotencyTx(tx, scopedKey, user!.id, async () => {
        const r = await runInSaveTx(tx, { saveId: f.id, userId: user!.id, argv: ["undo"], kind: "admin" });
        return { code: r.code, version: r.version, persisted: r.persisted };
      });
      if (boundary.claimed) await completeLegacyUndoBoundary(tx, user!.id, rawKey, scopedKey, out.value);
      return out;
    });
    const afterVersion = (await db.select().from(save).where(eq(save.id, f.id)))[0]!.version;
    check("交错前置：新版撤销成功且只推进一次",
      newer.value.code === 0 && afterVersion === beforeVersion + 1,
      `code=${newer.value.code}，version ${beforeVersion}→${afterVersion}`);

    // 旧生产入口（withIdempotency(rawKey)）在新版提交之后才恢复：必须回放，不能执行。
    let oldExecuted = 0;
    const older = await withIdempotency(rawKey, user!.id, async () => {
      oldExecuted += 1;
      throw new Error("旧入口不应执行");
    });
    const finalVersion = (await db.select().from(save).where(eq(save.id, f.id)))[0]!.version;
    const afterFiles = await loadDir(db, f.id);
    const beforeBackups = Object.keys(beforeFiles).filter((p) => p.startsWith("backups/")).length;
    const afterBackups = Object.keys(afterFiles).filter((p) => p.startsWith("backups/")).length;
    check("旧入口回放镜像结果、不再执行", oldExecuted === 0 && older.replayed === true,
      `executed=${oldExecuted} replayed=${older.replayed}`);
    check("发布交错后版本/备份只变化一次",
      afterVersion === finalVersion && afterBackups === beforeBackups - 1,
      `version ${beforeVersion}→${finalVersion}，备份 ${beforeBackups}→${afterBackups}`);
  }

  // ── 1h. A-4 并发交错：新版占住 raw 键时旧入口在唯一索引上等待并回放（真实 PG） ──
  {
    const f = await makeSave("T01 PG 发布交错并发");
    const { execFileSync } = await import("node:child_process");
    const auto = JSON.parse(execFileSync(process.env.PYTHON_BIN ?? "python3",
      ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], { encoding: "utf8" }));
    await db.transaction(async (tx) => {
      const files = await loadDir(tx, f.id);
      const w = JSON.parse(files["world.json"]!.toString("utf8")) as Record<string, any>;
      w.auto = auto;
      await writeDir(tx, f.id, { ...files, "world.json": Buffer.from(JSON.stringify(w)) });
    });
    const { dispatchInSave } = await import("../src/engine-client/dispatch");
    await dispatchInSave({ saveId: f.id, mode: "event", seed: 4, userId: user!.id });
    await dispatchInSave({ saveId: f.id, mode: "event", seed: 20, userId: user!.id });
    const {
      claimLegacyUndoBoundary, completeLegacyUndoBoundary, scopedIdempotencyKey,
      withIdempotencyTx, runInSaveTx, withIdempotency,
    } = await import("../src/engine-client/run");

    const rawKey = `pg-crossdeploy-concurrent-${Date.now()}`;
    const scopedKey = scopedIdempotencyKey("undo", user!.id, f.id, rawKey);
    const beforeVersion = (await db.select().from(save).where(eq(save.id, f.id)))[0]!.version;
    const beforeFiles = await loadDir(db, f.id);
    let oldExecuted = 0;
    let releaseClaim!: () => void;
    const claimHeld = new Promise<void>((resolve) => { releaseClaim = resolve; });
    let releaseNew!: () => void;
    const oldIsWaiting = new Promise<void>((resolve) => { releaseNew = resolve; });

    const newerPromise = db.transaction(async (tx) => {
      const boundary = await claimLegacyUndoBoundary(tx, user!.id, rawKey, scopedKey);
      releaseClaim();
      if (boundary.blocker) throw new Error(boundary.blocker.kind);
      // 用真实数据库锁等待作屏障；引擎可能不到100ms，不能用其耗时推断旧入口阻塞。
      await oldIsWaiting;
      const out = await withIdempotencyTx(tx, scopedKey, user!.id, async () => {
        const r = await runInSaveTx(tx, { saveId: f.id, userId: user!.id, argv: ["undo"], kind: "admin" });
        return { code: r.code, version: r.version, persisted: r.persisted };
      });
      if (boundary.claimed) await completeLegacyUndoBoundary(tx, user!.id, rawKey, scopedKey, out.value);
      return out;
    });
    await claimHeld;
    const oldStart = Date.now();
    const olderPromise = withIdempotency(rawKey, user!.id, async () => {
      oldExecuted += 1;
      throw new Error("旧入口不应执行");
    });
    const observer = postgres(url, { max: 1, prepare: false });
    let observedLock = false;
    try {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const [stat] = await observer<{ waiting: boolean }[]>`
          select exists(
            select 1 from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
              and query ilike '%idempotency%' and cardinality(pg_blocking_pids(pid)) > 0
          ) as waiting
        `;
        if (stat?.waiting) { observedLock = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally {
      releaseNew();
      await observer.end();
    }
    const [newer, older] = await Promise.all([newerPromise, olderPromise]);
    const oldWaitedMs = Date.now() - oldStart;
    const finalVersion = (await db.select().from(save).where(eq(save.id, f.id)))[0]!.version;
    const afterFiles = await loadDir(db, f.id);
    const beforeBackups = Object.keys(beforeFiles).filter((p) => p.startsWith("backups/")).length;
    const afterBackups = Object.keys(afterFiles).filter((p) => p.startsWith("backups/")).length;
    check("并发交错：新版成功、旧入口回放且不执行",
      newer.value.code === 0 && oldExecuted === 0 && older.replayed === true,
      `code=${newer.value.code} executed=${oldExecuted} replayed=${older.replayed}`);
    check("并发交错只撤一次",
      finalVersion === beforeVersion + 1 && afterBackups === beforeBackups - 1,
      `version ${beforeVersion}→${finalVersion}，备份 ${beforeBackups}→${afterBackups}`);
    // 旧入口必须在 raw 唯一索引上等待新事务，而不是抢在前面/提交后才发语句。
    check("旧入口确实在唯一索引上等待", observedLock, `pg_stat_activity确认锁等待，历时 ${oldWaitedMs}ms`);
  }

  // ── 1j. B2：新事务在唯一索引上等待期间回滚，旧入口应恰好执行一次（真实 PG） ──
  {
    const f = await makeSave("T01 PG 新版回滚后旧入口执行");
    const { execFileSync } = await import("node:child_process");
    const auto = JSON.parse(execFileSync(process.env.PYTHON_BIN ?? "python3",
      ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], { encoding: "utf8" }));
    await db.transaction(async (tx) => {
      const files = await loadDir(tx, f.id);
      const w = JSON.parse(files["world.json"]!.toString("utf8")) as Record<string, any>;
      w.auto = auto;
      await writeDir(tx, f.id, { ...files, "world.json": Buffer.from(JSON.stringify(w)) });
    });
    const { dispatchInSave } = await import("../src/engine-client/dispatch");
    await dispatchInSave({ saveId: f.id, mode: "event", seed: 4, userId: user!.id });
    await dispatchInSave({ saveId: f.id, mode: "event", seed: 20, userId: user!.id });
    const { claimLegacyUndoBoundary, scopedIdempotencyKey, withIdempotency } =
      await import("../src/engine-client/run");

    const rawKey = `pg-rollback-${Date.now()}`;
    const scopedKey = scopedIdempotencyKey("undo", user!.id, f.id, rawKey);
    const beforeVersion = (await db.select().from(save).where(eq(save.id, f.id)))[0]!.version;
    let releaseClaim!: () => void;
    const claimHeld = new Promise<void>((resolve) => { releaseClaim = resolve; });
    const failingTx = db.transaction(async (tx) => {
      const boundary = await claimLegacyUndoBoundary(tx, user!.id, rawKey, scopedKey);
      if (!boundary.claimed) throw new Error("未能占据 raw 键");
      releaseClaim();
      await new Promise((r) => setTimeout(r, 400));
      throw new Error("模拟新版事务失败");
    }).catch(() => "rolled-back");

    await claimHeld;
    let oldExecuted = 0;
    const older = await withIdempotency(rawKey, user!.id, async () => {
      oldExecuted += 1;
      return { code: 0, version: -1 } as never;
    });
    await failingTx;
    const afterVersion = (await db.select().from(save).where(eq(save.id, f.id)))[0]!.version;
    const leftover = await db.select().from(idempotency).where(eq(idempotency.key, rawKey));
    check("新版回滚后旧入口恰好执行一次", oldExecuted === 1 && older.replayed === false,
      `executed=${oldExecuted} replayed=${older.replayed}`);
    check("新版回滚不残留 pending 镜像", leftover.length === 1
      && !(leftover[0]!.response as Record<string, unknown>).pending,
      `raw 行数=${leftover.length}`);
    check("新版回滚后版本不因新版推进", afterVersion === beforeVersion, `${beforeVersion}→${afterVersion}`);
  }

  // ── 1k. C1：两个新版请求同键并发占据 raw 边界，只能有一个 claimed ──
  {
    const { claimLegacyUndoBoundary, scopedIdempotencyKey } = await import("../src/engine-client/run");
    const rawKey = `pg-claim-race-${Date.now()}`;
    const scopedKey = scopedIdempotencyKey("undo", user!.id, "claim-race-save", rawKey);
    const claimOnce = () => db.transaction(async (tx) => {
      const boundary = await claimLegacyUndoBoundary(tx, user!.id, rawKey, scopedKey);
      await new Promise((r) => setTimeout(r, 300));
      return boundary;
    });
    const results = await Promise.allSettled([claimOnce(), claimOnce()]);
    const fulfilled = results.filter((r) => r.status === "fulfilled") as PromiseFulfilledResult<{
      claimed: boolean; blocker: unknown;
    }>[];
    const claimedCount = fulfilled.filter((r) => r.value.claimed).length;
    check("并发 claim 只有一个占据 raw 键", fulfilled.length === 2 && claimedCount === 1,
      `fulfilled=${fulfilled.length} claimed=${claimedCount}`);
  }

  // ── 1m. 隔离级别前提：判定依赖 READ COMMITTED ──
  {
    const { sql } = await import("drizzle-orm");
    const result = await db.execute(sql`SHOW transaction_isolation`);
    const rows = Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? []);
    const iso = String((rows[0] as Record<string, unknown> | undefined)?.transaction_isolation ?? "");
    check("数据库隔离级别为 read committed（A-4 判定的前提）", iso === "read committed", `isolation=${iso}`);
  }

  // ── 1i. A-5 跨用户原始键：不读、不阻断、不回放他人记录（真实 PG） ──
  {
    const f = await makeSave("T01 PG 跨用户旧键");
    const { execFileSync } = await import("node:child_process");
    const auto = JSON.parse(execFileSync(process.env.PYTHON_BIN ?? "python3",
      ["-c", "import auto,json; print(json.dumps(auto.new_auto()))"], { encoding: "utf8" }));
    await db.transaction(async (tx) => {
      const files = await loadDir(tx, f.id);
      const w = JSON.parse(files["world.json"]!.toString("utf8")) as Record<string, any>;
      w.auto = auto;
      await writeDir(tx, f.id, { ...files, "world.json": Buffer.from(JSON.stringify(w)) });
    });
    const { dispatchInSave } = await import("../src/engine-client/dispatch");
    await dispatchInSave({ saveId: f.id, mode: "event", seed: 4, userId: user!.id });

    const [other] = await db.insert(appUser).values({ email: `t01-pg-other-${Date.now()}@test.invalid` }).returning();
    const rawKey = `pg-crossuser-${Date.now()}`;
    const otherResponse = { code: 0, stdout: "他人已撤销", stderr: "", version: 2, persisted: true, ms: 1 };
    await db.insert(idempotency).values({ key: rawKey, userId: other!.id, response: otherResponse as never });

    const {
      claimLegacyUndoBoundary, completeLegacyUndoBoundary, scopedIdempotencyKey,
      withIdempotencyTx, runInSaveTx,
    } = await import("../src/engine-client/run");
    const scopedKey = scopedIdempotencyKey("undo", user!.id, f.id, rawKey);
    const beforeVersion = (await db.select().from(save).where(eq(save.id, f.id)))[0]!.version;
    let claimBlocked: boolean = true;
    const out = await db.transaction(async (tx) => {
      const boundary = await claimLegacyUndoBoundary(tx, user!.id, rawKey, scopedKey);
      claimBlocked = boundary.blocker !== null;
      const value = await withIdempotencyTx(tx, scopedKey, user!.id, async () => {
        const r = await runInSaveTx(tx, { saveId: f.id, userId: user!.id, argv: ["undo"], kind: "admin" });
        return { code: r.code, version: r.version, persisted: r.persisted };
      });
      if (boundary.claimed) await completeLegacyUndoBoundary(tx, user!.id, rawKey, scopedKey, value.value);
      return value;
    });
    const afterVersion = (await db.select().from(save).where(eq(save.id, f.id)))[0]!.version;
    const [foreignRow] = await db.select().from(idempotency).where(eq(idempotency.key, rawKey));
    check("跨用户 raw 记录不阻断本用户", !claimBlocked);
    check("跨用户原始键下本用户撤销成功一次",
      out.value.code === 0 && afterVersion === beforeVersion + 1,
      `code=${out.value.code}，version ${beforeVersion}→${afterVersion}`);
    check("他人 raw 记录不被改写/删除",
      foreignRow!.userId === other!.id
      && (foreignRow!.response as Record<string, unknown>).stdout === "他人已撤销");
  }

  // ── 2. 并发同键只结算一次（两条独立连接） ──
  {
    const f = await makeSave("T01 PG 幂等并发");
    const ntBefore = Number(
      JSON.parse((await loadDir(db, f.id))["world.json"]!.toString("utf8")).nt ?? 0,
    );
    const key = `pg-t01-${Date.now()}`;
    const { scopedIdempotencyKey, withIdempotencyTx } = await import("../src/engine-client/run");
    const scoped = scopedIdempotencyKey("apply", user!.id, f.id, key);
    let executed = 0;
    const run = () =>
      db.transaction((tx) =>
        withIdempotencyTx(tx, scoped, user!.id, async () => {
          executed += 1;
          const files = await loadDir(tx, f.id);
          const w = JSON.parse(files["world.json"]!.toString("utf8")) as Record<string, any>;
          w.nt = Number(w.nt ?? 0) + 1;
          await writeDir(tx, f.id, { ...files, "world.json": Buffer.from(JSON.stringify(w)) });
          return { code: 0, marker: key };
        }, "fp-same"),
      );
    const results = await Promise.allSettled([run(), run(), run()]);
    const fulfilled = results.filter((r) => r.status === "fulfilled").length;
    const finalWorld = JSON.parse((await loadDir(db, f.id))["world.json"]!.toString("utf8"));
    check("并发同键只执行一次", executed === 1, `实际执行 ${executed} 次，成功返回 ${fulfilled} 次`);
    // 世界里的 nt 是引擎初始值加增量，所以只看「涨了多少」
    const ntAfter = Number(finalWorld.nt ?? 0);
    check("并发同键不双写", ntAfter - ntBefore === 1, `nt ${ntBefore} → ${ntAfter}（应只 +1）`);
  }
} catch (err) {
  check("检查脚本本身未异常", false, err instanceof Error ? err.message : String(err));
} finally {
  const failed = rows.filter((r) => !r.ok).length;
  console.log(`\n${rows.length - failed}/${rows.length} 通过`);
  process.exit(failed === 0 ? 0 : 1);
}
