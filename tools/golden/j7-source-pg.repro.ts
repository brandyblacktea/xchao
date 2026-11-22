/**
 * 阶段 1 J7 灾害来源与撤销隔离验证：真实 PG 隔离提交、并发锁、断线重送、失败回滚与撤销验收。
 * 仅使用本机专用 PG 空库与测试表，测试结束后清理并验证零残留。
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";

const execFileAsync = promisify(execFile);

const url = process.env.DATABASE_URL;
if (!url) {
  throw new Error("缺少 DATABASE_URL（仅允许本机专用 PG）");
}
const parsedHost = new URL(url).hostname;
if (!["localhost", "127.0.0.1", "[::1]"].includes(parsedHost)) {
  throw new Error(`仅允许本机隔离数据库，当前 host=${parsedHost}`);
}

const sql = postgres(url, { max: 6, prepare: false });
const verifySql = postgres(url, { max: 2, prepare: false });

const CTX = {
  saveLineageId: "lineage_pg_j7_001",
  saveId: "save_pg_j7_001",
  epochId: "epoch_pg_j7_001",
};

let checks = 0;
function check(name: string, cond: boolean): void {
  assert(cond, `断言失败: ${name}`);
  checks += 1;
  console.log(`PASS ${name}`);
}

function sha256Hex(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

interface ProbeResponse {
  cmd: string;
  rc: number;
  stdout: string;
  stderr: string;
  births?: Array<{
    authorityKey: {
      saveLineageId: string;
      saveId: string;
      epochId: string;
      j2TxStep: string;
      province: string;
    };
    birthTurn: number;
    j2LineSha256: string;
  }>;
  attributions?: Array<{
    settleTurn: number;
    settleJ2Step: string;
    sourceKey: {
      j2TxStep: string;
      province: string;
    };
  }>;
  voided_txs?: string[];
  void_unknowns?: unknown[];
  active_proof?: Record<string, unknown> | null;
  active_proof_json?: string | null;
  active_proof_sha256?: string | null;
  active_proof_size?: number;
  high_watermark_tx_seq: number;
  new_arch_files: string[];
  new_errors: unknown[];
  file_digests: Record<string, { size: number; sha256: string }>;
}

async function runProbeSubprocess(
  reqPayload: Record<string, unknown>,
  envOverrides?: Record<string, string>,
): Promise<ProbeResponse> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "python3",
      ["-B", "tools/golden/j7_source_probe.py"],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          PYTHONHASHSEED: "0",
          TZ: "Asia/Shanghai",
          PYTHONIOENCODING: "utf-8",
          ...(envOverrides ?? {}),
        },
        maxBuffer: 10 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`probe 失败 (${err.message}): ${stderr || stdout}`));
          return;
        }
        try {
          resolve(JSON.parse(stdout) as ProbeResponse);
        } catch (parseErr) {
          reject(new Error(`probe 输出解析失败: ${String(parseErr)} | stdout=${stdout}`));
        }
      },
    );
    child.stdin?.write(JSON.stringify(reqPayload));
    child.stdin?.end();
  });
}

async function setupTables(): Promise<void> {
  await sql.unsafe(`
    DROP TABLE IF EXISTS j7_iso_request_dedup;
    DROP TABLE IF EXISTS j7_iso_attribution;
    DROP TABLE IF EXISTS j7_iso_proof_audit;
    DROP TABLE IF EXISTS j7_iso_paired_snapshot;
    DROP TABLE IF EXISTS j7_iso_file;
    DROP TABLE IF EXISTS j7_iso_save;

    CREATE TABLE j7_iso_save (
      save_lineage_id TEXT NOT NULL,
      save_id TEXT NOT NULL,
      epoch_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      active_proof_json TEXT,
      active_proof_sha256 TEXT,
      high_watermark_tx_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (save_lineage_id, save_id)
    );

    CREATE TABLE j7_iso_file (
      save_lineage_id TEXT NOT NULL,
      save_id TEXT NOT NULL,
      path TEXT NOT NULL,
      content_b64 TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      size INTEGER NOT NULL,
      is_old_archive BOOLEAN NOT NULL DEFAULT FALSE,
      PRIMARY KEY (save_lineage_id, save_id, path)
    );

    CREATE TABLE j7_iso_paired_snapshot (
      save_lineage_id TEXT NOT NULL,
      save_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      prev_version INTEGER NOT NULL,
      world_sha256 TEXT NOT NULL,
      npz_sha256 TEXT,
      active_proof_json TEXT,
      active_proof_sha256 TEXT,
      files_json TEXT NOT NULL,
      PRIMARY KEY (save_lineage_id, save_id, version)
    );

    CREATE TABLE j7_iso_proof_audit (
      id SERIAL PRIMARY KEY,
      save_lineage_id TEXT NOT NULL,
      save_id TEXT NOT NULL,
      epoch_id TEXT NOT NULL,
      j2_tx_step TEXT NOT NULL,
      province TEXT NOT NULL,
      birth_turn INTEGER NOT NULL,
      j2_line_sha256 TEXT NOT NULL,
      proof_sha256 TEXT NOT NULL,
      voided BOOLEAN NOT NULL DEFAULT FALSE,
      voided_by_version INTEGER,
      created_version INTEGER NOT NULL
    );

    CREATE TABLE j7_iso_attribution (
      id SERIAL PRIMARY KEY,
      save_lineage_id TEXT NOT NULL,
      save_id TEXT NOT NULL,
      epoch_id TEXT NOT NULL,
      settle_turn INTEGER NOT NULL,
      settle_j2_step TEXT NOT NULL,
      source_j2_tx_step TEXT NOT NULL,
      voided BOOLEAN NOT NULL DEFAULT FALSE,
      voided_by_version INTEGER,
      created_version INTEGER NOT NULL
    );

    CREATE TABLE j7_iso_request_dedup (
      save_lineage_id TEXT NOT NULL,
      save_id TEXT NOT NULL,
      request_key TEXT NOT NULL,
      payload_sha256 TEXT NOT NULL,
      committed_version INTEGER NOT NULL,
      result_json TEXT NOT NULL,
      PRIMARY KEY (save_lineage_id, save_id, request_key)
    );
  `);
}

async function cleanupTables(): Promise<void> {
  await sql.unsafe(`
    DROP TABLE IF EXISTS j7_iso_request_dedup;
    DROP TABLE IF EXISTS j7_iso_attribution;
    DROP TABLE IF EXISTS j7_iso_proof_audit;
    DROP TABLE IF EXISTS j7_iso_paired_snapshot;
    DROP TABLE IF EXISTS j7_iso_file;
    DROP TABLE IF EXISTS j7_iso_save;
  `);
}

async function collectDirFiles(dir: string): Promise<Array<{ path: string; contentB64: string; sha256: string; size: number }>> {
  const out: Array<{ path: string; contentB64: string; sha256: string; size: number }> = [];
  async function walk(cur: string): Promise<void> {
    const entries = await readdir(cur, { withFileTypes: true });
    for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        await walk(full);
      } else if (ent.isFile()) {
        const rel = path.relative(dir, full).replaceAll(path.sep, "/");
        const buf = await readFile(full);
        out.push({
          path: rel,
          contentB64: buf.toString("base64"),
          sha256: sha256Hex(buf),
          size: buf.length,
        });
      }
    }
  }
  await walk(dir);
  return out;
}

interface TxOptions {
  requestKey: string;
  expectedVersion: number;
  argv: string[];
  failSink?: boolean;
  failEvlogWrite?: boolean;
  injectPgFailureBeforeCommit?: boolean;
  requirePairedSnapshotOnUndo?: boolean;
  sleepBeforeEngineMs?: number;
}

interface TxResult {
  replayed: boolean;
  committedVersion: number;
  probe: ProbeResponse;
}

async function executeIsolatedPgTx(opts: TxOptions): Promise<TxResult> {
  const payloadCanonical = JSON.stringify({ argv: opts.argv, expectedVersion: opts.expectedVersion });
  const payloadSha = sha256Hex(payloadCanonical);

  return sql.begin(async (tx) => {
    const [saveRow] = await tx`
      SELECT save_lineage_id, save_id, epoch_id, version, active_proof_json, active_proof_sha256, high_watermark_tx_seq
      FROM j7_iso_save
      WHERE save_lineage_id = ${CTX.saveLineageId} AND save_id = ${CTX.saveId}
      FOR UPDATE
    `;
    if (!saveRow) {
      throw new Error("save_not_found");
    }
    if (saveRow.epoch_id !== CTX.epochId) {
      throw new Error("epoch_mismatch");
    }

    const [dedupRow] = await tx`
      SELECT payload_sha256, committed_version, result_json
      FROM j7_iso_request_dedup
      WHERE save_lineage_id = ${CTX.saveLineageId} AND save_id = ${CTX.saveId} AND request_key = ${opts.requestKey}
    `;
    if (dedupRow) {
      if (dedupRow.payload_sha256 !== payloadSha) {
        throw new Error("conflict_payload");
      }
      return {
        replayed: true,
        committedVersion: Number(dedupRow.committed_version),
        probe: JSON.parse(String(dedupRow.result_json)) as ProbeResponse,
      };
    }

    const currentVersion = Number(saveRow.version);
    if (opts.expectedVersion !== currentVersion) {
      throw new Error(`version_mismatch: expected=${opts.expectedVersion}, actual=${currentVersion}`);
    }

    if (opts.sleepBeforeEngineMs && opts.sleepBeforeEngineMs > 0) {
      await new Promise((r) => setTimeout(r, opts.sleepBeforeEngineMs));
    }

    const isUndo = opts.argv[0] === "undo";
    let pairedSnap: {
      world_sha256: string;
      npz_sha256: string | null;
      active_proof_json: string | null;
      active_proof_sha256: string | null;
    } | null = null;
    if (isUndo && (opts.requirePairedSnapshotOnUndo ?? true)) {
      const [snapRow] = await tx`
        SELECT world_sha256, npz_sha256, active_proof_json, active_proof_sha256
        FROM j7_iso_paired_snapshot
        WHERE save_lineage_id = ${CTX.saveLineageId} AND save_id = ${CTX.saveId} AND version = ${currentVersion}
      `;
      if (!snapRow) {
        throw new Error("missing_paired_snapshot");
      }
      pairedSnap = {
        world_sha256: String(snapRow.world_sha256),
        npz_sha256: snapRow.npz_sha256 ? String(snapRow.npz_sha256) : null,
        active_proof_json: snapRow.active_proof_json ? String(snapRow.active_proof_json) : null,
        active_proof_sha256: snapRow.active_proof_sha256 ? String(snapRow.active_proof_sha256) : null,
      };
    }

    const activeFiles = await tx`
      SELECT path, content_b64
      FROM j7_iso_file
      WHERE save_lineage_id = ${CTX.saveLineageId} AND save_id = ${CTX.saveId} AND is_old_archive = FALSE
      ORDER BY path
    `;

    const voidRows = await tx`
      SELECT DISTINCT split_part(j2_tx_step, '.', 1) AS tx_id
      FROM j7_iso_proof_audit
      WHERE save_lineage_id = ${CTX.saveLineageId} AND save_id = ${CTX.saveId} AND voided = TRUE
    `;
    const knownVoidedTxs = voidRows.map((r) => String(r.tx_id));

    const sandboxDir = await mkdtemp(path.join(tmpdir(), "xchao-j7-pg-"));
    try {
      for (const row of activeFiles) {
        const target = path.join(sandboxDir, String(row.path));
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, Buffer.from(String(row.content_b64), "base64"));
      }
      const worldPath = path.join(sandboxDir, "world.json");

      const probeRes = await runProbeSubprocess(
        {
          worldPath,
          argv: opts.argv,
          ctx: CTX,
          incomingProofJson: saveRow.active_proof_json ?? null,
          expectedProofSha256: saveRow.active_proof_sha256 ?? null,
          knownVoidedTxs,
          failSink: Boolean(opts.failSink),
        },
        opts.failEvlogWrite ? { XCHAO_EVLOG_FAIL_WRITE: "1" } : undefined,
      );

      const nextVersion = currentVersion + 1;
      const newFiles = await collectDirFiles(sandboxDir);
      const worldFile = newFiles.find((f) => f.path === "world.json");
      const npzFile = newFiles.find((f) => f.path === "abm_state.npz");
      if (!worldFile) {
        throw new Error("missing_world_after_exec");
      }

      if (isUndo && pairedSnap) {
        if (worldFile.sha256 !== pairedSnap.world_sha256) {
          throw new Error("undo_world_sha_mismatch");
        }
        if ((npzFile?.sha256 ?? null) !== pairedSnap.npz_sha256) {
          throw new Error("undo_npz_sha_mismatch");
        }
      }

      const nextProofJson = isUndo
        ? (pairedSnap?.active_proof_json ?? null)
        : (probeRes.active_proof_json ?? null);
      const nextProofSha = isUndo
        ? (pairedSnap?.active_proof_sha256 ?? null)
        : (probeRes.active_proof_sha256 ?? null);

      const preWorldFile = activeFiles.find((f) => f.path === "world.json");
      const preNpzFile = activeFiles.find((f) => f.path === "abm_state.npz");
      const preWorldSha = preWorldFile ? sha256Hex(Buffer.from(String(preWorldFile.content_b64), "base64")) : "";
      const preNpzSha = preNpzFile ? sha256Hex(Buffer.from(String(preNpzFile.content_b64), "base64")) : null;

      await tx`
        UPDATE j7_iso_save
        SET version = ${nextVersion},
            active_proof_json = ${nextProofJson},
            active_proof_sha256 = ${nextProofSha},
            high_watermark_tx_seq = GREATEST(high_watermark_tx_seq, ${probeRes.high_watermark_tx_seq})
        WHERE save_lineage_id = ${CTX.saveLineageId} AND save_id = ${CTX.saveId}
      `;

      await tx`
        DELETE FROM j7_iso_file
        WHERE save_lineage_id = ${CTX.saveLineageId} AND save_id = ${CTX.saveId} AND is_old_archive = FALSE
      `;
      for (const f of newFiles) {
        await tx`
          INSERT INTO j7_iso_file (save_lineage_id, save_id, path, content_b64, sha256, size, is_old_archive)
          VALUES (${CTX.saveLineageId}, ${CTX.saveId}, ${f.path}, ${f.contentB64}, ${f.sha256}, ${f.size}, FALSE)
          ON CONFLICT (save_lineage_id, save_id, path) DO UPDATE
          SET content_b64 = EXCLUDED.content_b64, sha256 = EXCLUDED.sha256, size = EXCLUDED.size, is_old_archive = FALSE
        `;
      }

      if (!isUndo && opts.argv[0] !== "init") {
        await tx`
          INSERT INTO j7_iso_paired_snapshot (
            save_lineage_id, save_id, version, prev_version, world_sha256, npz_sha256, active_proof_json, active_proof_sha256, files_json
          ) VALUES (
            ${CTX.saveLineageId}, ${CTX.saveId}, ${nextVersion}, ${currentVersion},
            ${preWorldSha}, ${preNpzSha}, ${saveRow.active_proof_json ?? null}, ${saveRow.active_proof_sha256 ?? null},
            ${JSON.stringify(activeFiles.map((x) => x.path))}
          )
        `;
      }

      if (isUndo) {
        const voidSet = probeRes.voided_txs ?? [];
        for (const vtx of voidSet) {
          await tx`
            UPDATE j7_iso_proof_audit
            SET voided = TRUE, voided_by_version = ${nextVersion}
            WHERE save_lineage_id = ${CTX.saveLineageId} AND save_id = ${CTX.saveId} AND split_part(j2_tx_step, '.', 1) = ${vtx}
          `;
          await tx`
            UPDATE j7_iso_attribution
            SET voided = TRUE, voided_by_version = ${nextVersion}
            WHERE save_lineage_id = ${CTX.saveLineageId} AND save_id = ${CTX.saveId} AND split_part(settle_j2_step, '.', 1) = ${vtx}
          `;
        }
      } else {
        for (const b of probeRes.births ?? []) {
          await tx`
            INSERT INTO j7_iso_proof_audit (
              save_lineage_id, save_id, epoch_id, j2_tx_step, province, birth_turn, j2_line_sha256, proof_sha256, created_version
            ) VALUES (
              ${CTX.saveLineageId}, ${CTX.saveId}, ${CTX.epochId}, ${b.authorityKey.j2TxStep},
              ${b.authorityKey.province}, ${b.birthTurn}, ${b.j2LineSha256}, ${probeRes.active_proof_sha256 ?? ""}, ${nextVersion}
            )
          `;
        }
        for (const a of probeRes.attributions ?? []) {
          await tx`
            INSERT INTO j7_iso_attribution (
              save_lineage_id, save_id, epoch_id, settle_turn, settle_j2_step, source_j2_tx_step, created_version
            ) VALUES (
              ${CTX.saveLineageId}, ${CTX.saveId}, ${CTX.epochId}, ${a.settleTurn},
              ${a.settleJ2Step}, ${a.sourceKey.j2TxStep}, ${nextVersion}
            )
          `;
        }
      }

      await tx`
        INSERT INTO j7_iso_request_dedup (
          save_lineage_id, save_id, request_key, payload_sha256, committed_version, result_json
        ) VALUES (
          ${CTX.saveLineageId}, ${CTX.saveId}, ${opts.requestKey}, ${payloadSha}, ${nextVersion}, ${JSON.stringify(probeRes)}
        )
      `;

      if (opts.injectPgFailureBeforeCommit) {
        throw new Error("injected_pg_failure_before_commit");
      }

      return {
        replayed: false,
        committedVersion: nextVersion,
        probe: probeRes,
      };
    } finally {
      await rm(sandboxDir, { recursive: true, force: true });
    }
  });
}

async function seedEmptySave(): Promise<void> {
  await sql`
    INSERT INTO j7_iso_save (save_lineage_id, save_id, epoch_id, version, active_proof_json, active_proof_sha256, high_watermark_tx_seq)
    VALUES (${CTX.saveLineageId}, ${CTX.saveId}, ${CTX.epochId}, 0, NULL, NULL, 0)
  `;
}

async function main(): Promise<void> {
  try {
    await setupTables();
    await seedEmptySave();

    // 1. init -> 同旬两灾 -> undo 新灾 -> 重做新步号 -> act 结算 -> undo 只撤结算
    const rInit = await executeIsolatedPgTx({ requestKey: "req-init", expectedVersion: 0, argv: ["init"] });
    check("真PG初始化提交成功", rInit.committedVersion === 1);

    const rEv1 = await executeIsolatedPgTx({ requestKey: "req-ev1", expectedVersion: 1, argv: ["event", "--seed", "38"] });
    check("真PG第一灾 T000002.2 出生", rEv1.probe.births?.[0]?.authorityKey.j2TxStep === "T000002.2");

    const rEv2 = await executeIsolatedPgTx({ requestKey: "req-ev2", expectedVersion: 2, argv: ["event", "--seed", "59"] });
    check("真PG同旬第二灾 T000003.2 出生", rEv2.probe.births?.[0]?.authorityKey.j2TxStep === "T000003.2");

    const rUndoNew = await executeIsolatedPgTx({ requestKey: "req-undo-new", expectedVersion: 3, argv: ["undo"] });
    check("真PG撤掉新灾恢复旧链 T000002.2", JSON.parse(String((await verifySql`SELECT active_proof_json FROM j7_iso_save WHERE save_id = ${CTX.saveId}`)[0]!.active_proof_json)).j2TxStep === "T000002.2");
    check("撤销保留作废审计行", Number((await verifySql`SELECT count(*)::int AS n FROM j7_iso_proof_audit WHERE j2_tx_step = 'T000003.2' AND voided = TRUE`)[0]!.n) === 1);
    check("撤销未回退高水位", rUndoNew.probe.high_watermark_tx_seq >= 3);

    const rRedo = await executeIsolatedPgTx({ requestKey: "req-redo", expectedVersion: 4, argv: ["event", "--seed", "59"] });
    check("真PG重做分配新步号 T000004.2", rRedo.probe.births?.[0]?.authorityKey.j2TxStep === "T000004.2");

    const rAct = await executeIsolatedPgTx({
      requestKey: "req-act1",
      expectedVersion: 5,
      argv: ["act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "顾惜珠", "--seed", "1"],
    });
    check("真PG结算归属到 T000004.2", rAct.probe.attributions?.[0]?.sourceKey.j2TxStep === "T000004.2");

    const rUndoSettle = await executeIsolatedPgTx({ requestKey: "req-undo-settle", expectedVersion: 6, argv: ["undo"] });
    const [afterUndoSettleSave] = await verifySql`SELECT active_proof_json, version FROM j7_iso_save WHERE save_id = ${CTX.saveId}`;
    check("只撤结算不改变原始灾害身份 T000004.2", JSON.parse(String(afterUndoSettleSave!.active_proof_json)).j2TxStep === "T000004.2");
    check("作废结算归属保留审计", Number((await verifySql`SELECT count(*)::int AS n FROM j7_iso_attribution WHERE voided = TRUE`)[0]!.n) === 1);

    const verBeforeFaults = Number(afterUndoSettleSave!.version);
    const [preWorldRow] = await verifySql`SELECT sha256 FROM j7_iso_file WHERE save_id = ${CTX.saveId} AND path = 'world.json'`;

    // 2. 注入引擎 J2/sink 写失败 -> PG 事务回滚，版本与文件不变
    let j2FailCaught = false;
    try {
      await executeIsolatedPgTx({
        requestKey: "req-fail-j2",
        expectedVersion: verBeforeFaults,
        argv: ["event", "--seed", "38"],
        failEvlogWrite: true,
      });
    } catch {
      j2FailCaught = true;
    }
    check("注入J2写失败拦截并回滚", j2FailCaught);
    check("J2失败后版本和world摘要不变", Number((await verifySql`SELECT version FROM j7_iso_save WHERE save_id = ${CTX.saveId}`)[0]!.version) === verBeforeFaults && (await verifySql`SELECT sha256 FROM j7_iso_file WHERE save_id = ${CTX.saveId} AND path = 'world.json'`)[0]!.sha256 === preWorldRow!.sha256);

    // 3. 注入提交前 PG 失败 -> 权威版本和文件不变
    let pgFailCaught = false;
    try {
      await executeIsolatedPgTx({
        requestKey: "req-fail-pg",
        expectedVersion: verBeforeFaults,
        argv: ["act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "顾惜珠", "--seed", "2"],
        injectPgFailureBeforeCommit: true,
      });
    } catch {
      pgFailCaught = true;
    }
    check("注入提交前PG失败回滚", pgFailCaught);
    check("PG失败后版本和world摘要不变", Number((await verifySql`SELECT version FROM j7_iso_save WHERE save_id = ${CTX.saveId}`)[0]!.version) === verBeforeFaults && (await verifySql`SELECT sha256 FROM j7_iso_file WHERE save_id = ${CTX.saveId} AND path = 'world.json'`)[0]!.sha256 === preWorldRow!.sha256);

    // 4. 注入撤销缺证（删掉配对快照）-> 拒绝提交
    let undoMissingSnapCaught = false;
    await sql.begin(async (tx) => {
      await tx`DELETE FROM j7_iso_paired_snapshot WHERE save_id = ${CTX.saveId} AND version = ${verBeforeFaults}`;
    });
    // 实际上 verBeforeFaults 是 undo 产出的版本，本身没有 paired_snapshot；再提交一笔 act 然后删它的配对快照来测试
    const rActForSnap = await executeIsolatedPgTx({
      requestKey: "req-act-snap",
      expectedVersion: verBeforeFaults,
      argv: ["act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "顾惜珠", "--seed", "3"],
    });
    await sql`DELETE FROM j7_iso_paired_snapshot WHERE save_id = ${CTX.saveId} AND version = ${rActForSnap.committedVersion}`;
    try {
      await executeIsolatedPgTx({
        requestKey: "req-undo-nosnap",
        expectedVersion: rActForSnap.committedVersion,
        argv: ["undo"],
      });
    } catch (e) {
      undoMissingSnapCaught = String(e).includes("missing_paired_snapshot");
    }
    check("撤销缺少配对快照被拒绝", undoMissingSnapCaught);

    // 5. 相同请求并发（FOR UPDATE 锁与去重）+ 提交后断线重送
    const curVer = rActForSnap.committedVersion;
    const concKey = "req-conc-same";
    const concArgv = ["act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "顾惜珠", "--seed", "4"];
    const [c1, c2] = await Promise.all([
      executeIsolatedPgTx({ requestKey: concKey, expectedVersion: curVer, argv: concArgv, sleepBeforeEngineMs: 80 }),
      executeIsolatedPgTx({ requestKey: concKey, expectedVersion: curVer, argv: concArgv }),
    ]);
    check("相同请求并发只有一个执行且另一个幂等重放", (c1.replayed !== c2.replayed) && c1.committedVersion === c2.committedVersion);

    // 提交后断线重送：同键同载荷 -> 原结果；同键异载荷 -> 拒绝
    const replay = await executeIsolatedPgTx({ requestKey: concKey, expectedVersion: curVer, argv: concArgv });
    check("提交后断线同键同载荷重送返回原结果", replay.replayed === true && replay.committedVersion === c1.committedVersion);

    let conflictCaught = false;
    try {
      await executeIsolatedPgTx({
        requestKey: concKey,
        expectedVersion: curVer,
        argv: ["act", "--type", "拨款", "--target", "E04", "--amount", "6", "--actor", "顾惜珠", "--seed", "4"],
      });
    } catch (e) {
      conflictCaught = String(e).includes("conflict_payload");
    }
    check("同键异载荷拒绝 conflict_payload", conflictCaught);

    // 不同 requestKey 并发竞争同一 expectedVersion -> 一胜一版本冲突
    const raceVer = c1.committedVersion;
    const raceResults = await Promise.allSettled([
      executeIsolatedPgTx({ requestKey: "req-race-a", expectedVersion: raceVer, argv: concArgv, sleepBeforeEngineMs: 60 }),
      executeIsolatedPgTx({ requestKey: "req-race-b", expectedVersion: raceVer, argv: concArgv }),
    ]);
    const fulfilled = raceResults.filter((r) => r.status === "fulfilled").length;
    const rejected = raceResults.filter((r) => r.status === "rejected").length;
    check("不同键并发竞争同版本一胜一拒", fulfilled === 1 && rejected === 1);

    // 6. 清理后零残留验证（独立连接核验）
    await cleanupTables();
    const leftTables = await verifySql`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name LIKE 'j7_iso_%'
    `;
    check("清理后测试表零残留", leftTables.length === 0);

    console.log(`\n全部 ${checks}/${checks} 项真 PG 断言通过`);
  } finally {
    await sql.end({ timeout: 5 });
    await verifySql.end({ timeout: 5 });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
