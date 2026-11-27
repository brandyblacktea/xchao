/**
 * 阶段 1 J7 灾害来源与撤销隔离验证：真实 PG 隔离提交、并发锁、断线重送、失败回滚、旧归档留存与撤销验收。
 * 仅允许连接本机专用回环空库（禁止普通本机库及任何覆盖目标的参数/环境变量），测试结束后清理并验证零残留。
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

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const ALLOWED_ISOLATED_DB_RE = /^xchao_j7_iso(?:_[a-z0-9_]+)?$/;

interface ValidatedPgTarget {
  url: string;
  host: string;
  port: number;
  database: string;
}

function validateIsolatedPgTarget(
  rawUrl: string | undefined,
  envObj: Record<string, string | undefined>,
): ValidatedPgTarget {
  for (const key of Object.keys(envObj)) {
    if (key.toUpperCase().startsWith("PG") && envObj[key] !== undefined && envObj[key] !== "") {
      throw new Error(`禁止设置可能影响 PG 连接或 schema 的环境变量: ${key}`);
    }
  }
  if (!rawUrl) {
    throw new Error("缺少 DATABASE_URL（仅允许本机专用回环隔离空库）");
  }
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(`不支持的数据库协议: ${parsed.protocol}`);
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error(`仅允许本机回环数据库，当前 host=${parsed.hostname}`);
  }
  if (parsed.search !== "" || Array.from(parsed.searchParams.keys()).length > 0) {
    throw new Error(`禁止在 DATABASE_URL 中携带任何可能改变连接或 schema 的查询参数: ${parsed.search}`);
  }
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
  if (!dbName || !ALLOWED_ISOLATED_DB_RE.test(dbName)) {
    throw new Error(`仅允许专用隔离空库（匹配 ${ALLOWED_ISOLATED_DB_RE}），拒绝普通库: ${dbName || "(空)"}`);
  }
  const port = parsed.port ? Number(parsed.port) : 5432;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`非法端口: ${parsed.port}`);
  }
  return {
    url: rawUrl,
    host: parsed.hostname === "[::1]" ? "::1" : parsed.hostname,
    port,
    database: dbName,
  };
}

function createVerifiedPgClient(target: ValidatedPgTarget, max = 6) {
  const client = postgres(target.url, { max, prepare: false });
  const opts = (client as unknown as {
    options: {
      host: string[];
      port: number[];
      database: string;
      connection?: Record<string, unknown>;
    };
  }).options;
  if (!opts || !Array.isArray(opts.host) || opts.host.length === 0) {
    throw new Error("无法校验驱动解析后的 host 列表");
  }
  for (const h of opts.host) {
    if (!LOOPBACK_HOSTS.has(h)) {
      throw new Error(`驱动实际目标 host 非回环地址: ${h}`);
    }
  }
  for (const p of opts.port) {
    if (p !== target.port) {
      throw new Error(`驱动实际目标 port 不匹配: expected=${target.port}, actual=${p}`);
    }
  }
  if (opts.database !== target.database) {
    throw new Error(`驱动实际目标 database 不匹配: expected=${target.database}, actual=${opts.database}`);
  }
  const connOpts = opts.connection ?? {};
  for (const k of Object.keys(connOpts)) {
    const lk = k.toLowerCase();
    if (lk === "search_path" || lk === "options") {
      throw new Error(`驱动启动参数包含禁止的 schema/连接覆盖项: ${k}`);
    }
  }
  return client;
}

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
  input_files: string[];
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
  new_j2_step_ids?: string[];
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

async function verifyEmptyIsolatedDatabase(
  sql: ReturnType<typeof createVerifiedPgClient>,
  target: ValidatedPgTarget,
): Promise<void> {
  const [info] = await sql`SELECT current_database() AS db, inet_server_port()::int AS port, current_schema() AS schema_name`;
  if (!info || info.db !== target.database || Number(info.port) !== target.port || info.schema_name !== "public") {
    throw new Error(`服务端实际连接目标或 schema 不匹配: ${JSON.stringify(info)}`);
  }
  // 使用 pg_catalog.pg_class + pg_namespace 盘点全部非系统表与序列，不受当前角色对象权限过滤影响；
  // 严格匹配 PostgreSQL 真实系统 schema（pg_catalog / information_schema / pg_toast / pg_temp_<pid> / pg_toast_temp_<pid>），
  // 禁用 LIKE 下划线通配符以防误跳过相似名称的普通 schema。
  const existingObjects = await sql`
    SELECT n.nspname AS schema_name, c.relname AS object_name, c.relkind AS kind
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
      AND n.nspname !~ '^pg_(toast_temp|temp)_[0-9]+$'
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    ORDER BY n.nspname, c.relname
  `;
  if (existingObjects.length > 0) {
    throw new Error(
      `拒绝在非空库上运行（pg_catalog 发现既有非系统对象）: ${existingObjects.map((r) => `${r.schema_name}.${r.object_name}(${r.kind})`).join(", ")}`,
    );
  }
}

async function setupTables(sql: ReturnType<typeof createVerifiedPgClient>): Promise<void> {
  await sql.unsafe(`
    CREATE TABLE j7_iso_save (
      save_lineage_id TEXT NOT NULL,
      save_id TEXT NOT NULL,
      epoch_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      has_active_source BOOLEAN NOT NULL DEFAULT FALSE,
      active_proof_json TEXT,
      active_proof_sha256 TEXT,
      high_watermark_tx_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (save_lineage_id, save_id),
      CONSTRAINT j7_iso_save_proof_digest_pair CHECK ((active_proof_json IS NULL) = (active_proof_sha256 IS NULL))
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
      committed_tx_id TEXT NOT NULL,
      world_sha256 TEXT NOT NULL,
      npz_sha256 TEXT,
      has_active_source BOOLEAN NOT NULL DEFAULT FALSE,
      active_proof_json TEXT,
      active_proof_sha256 TEXT,
      files_json TEXT NOT NULL,
      PRIMARY KEY (save_lineage_id, save_id, version),
      CONSTRAINT j7_iso_snap_proof_digest_pair CHECK ((active_proof_json IS NULL) = (active_proof_sha256 IS NULL))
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

async function cleanupTables(sql: ReturnType<typeof createVerifiedPgClient>): Promise<void> {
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

function assertProofDigestPair(proofJson: string | null, proofSha: string | null, label: string): void {
  if ((proofJson === null) !== (proofSha === null)) {
    throw new Error(`${label}: 证明与摘要必须成对出现`);
  }
  if (proofJson !== null && proofSha !== null) {
    const actual = sha256Hex(Buffer.from(proofJson, "utf8"));
    if (actual !== proofSha) {
      throw new Error(`${label}: 证明摘要不匹配 expected=${proofSha}, actual=${actual}`);
    }
  }
}

function computeExpectedVoidedTxsFromLock(
  indexJsonB64: string | undefined,
  pairedWorldSha256: string,
  committedTxId: string,
): string[] {
  if (!indexJsonB64) {
    throw new Error("missing_evlog_index_for_undo");
  }
  const idx = JSON.parse(Buffer.from(indexJsonB64, "base64").toString("utf8")) as {
    recent?: Array<{ tx?: string; pre?: string; voided?: boolean; nobk?: boolean }>;
  };
  const recent = idx.recent ?? [];
  const targetPre = pairedWorldSha256.slice(0, 16);
  let fallbackIdx = -1;
  let foundIdx = -1;
  for (let i = recent.length - 1; i >= 0; i--) {
    const r = recent[i]!;
    if (r.voided || r.pre !== targetPre) continue;
    if (!r.nobk) {
      foundIdx = i;
      break;
    }
    if (fallbackIdx === -1) fallbackIdx = i;
  }
  const idxToUse = foundIdx !== -1 ? foundIdx : fallbackIdx;
  if (idxToUse === -1) {
    throw new Error("missing_void_match_in_trusted_index");
  }
  const expected = recent
    .slice(idxToUse)
    .filter((r) => !r.voided && typeof r.tx === "string")
    .map((r) => String(r.tx));
  if (expected.length === 0 || !expected.includes(committedTxId)) {
    throw new Error(`expected_void_mismatch_with_snapshot: index=${JSON.stringify(expected)}, snapTx=${committedTxId}`);
  }
  return expected;
}

interface TxOptions {
  requestKey: string;
  expectedVersion: number;
  argv: string[];
  failSink?: boolean;
  failEvlogWrite?: boolean;
  injectPgFailureBeforeCommit?: boolean;
  overrideExpectedVoidsForTest?: string[];
  sleepBeforeEngineMs?: number;
  rotateBytes?: number;
  terminateBackendBeforeCommit?: () => Promise<void>;
  simulateDisconnectAfterCommit?: boolean;
}

interface TxResult {
  replayed: boolean;
  committedVersion: number;
  probe: ProbeResponse;
}

async function executeIsolatedPgTx(
  sql: ReturnType<typeof createVerifiedPgClient>,
  opts: TxOptions,
): Promise<TxResult> {
  const payloadCanonical = JSON.stringify({ argv: opts.argv, expectedVersion: opts.expectedVersion });
  const payloadSha = sha256Hex(payloadCanonical);

  const txResult = await sql.begin(async (tx) => {
    const [saveRow] = await tx`
      SELECT save_lineage_id, save_id, epoch_id, version, has_active_source, active_proof_json, active_proof_sha256, high_watermark_tx_seq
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

    const lockedProofJson = saveRow.active_proof_json ? String(saveRow.active_proof_json) : null;
    const lockedProofSha = saveRow.active_proof_sha256 ? String(saveRow.active_proof_sha256) : null;
    assertProofDigestPair(lockedProofJson, lockedProofSha, "locked_save_row");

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

    const activeFiles = await tx`
      SELECT path, content_b64
      FROM j7_iso_file
      WHERE save_lineage_id = ${CTX.saveLineageId} AND save_id = ${CTX.saveId} AND is_old_archive = FALSE
      ORDER BY path
    `;

    const worldEntry = activeFiles.find((f) => f.path === "world.json");
    const currentTurn = worldEntry
      ? Number((JSON.parse(Buffer.from(String(worldEntry.content_b64), "base64").toString("utf8")) as { turn?: number }).turn ?? 0)
      : 0;

    const [activeAuditRow] = await tx`
      SELECT count(*)::int AS n
      FROM j7_iso_proof_audit
      WHERE save_lineage_id = ${CTX.saveLineageId}
        AND save_id = ${CTX.saveId}
        AND epoch_id = ${CTX.epochId}
        AND voided = FALSE
        AND birth_turn + 12 >= ${currentTurn}
    `;
    const expectActiveProof = Boolean(saveRow.has_active_source) || Number(activeAuditRow?.n ?? 0) > 0;
    if (expectActiveProof && (lockedProofJson === null || lockedProofSha === null)) {
      throw new Error("missing_evidence: 独立受信记录显示存在活动来源但证明或摘要丢失");
    }

    const voidRows = await tx`
      SELECT DISTINCT split_part(j2_tx_step, '.', 1) AS tx_id
      FROM j7_iso_proof_audit
      WHERE save_lineage_id = ${CTX.saveLineageId} AND save_id = ${CTX.saveId} AND voided = TRUE
    `;
    const knownVoidedTxs = voidRows.map((r) => String(r.tx_id));

    const isUndo = opts.argv[0] === "undo";
    let pairedSnap: {
      committed_tx_id: string;
      world_sha256: string;
      npz_sha256: string | null;
      has_active_source: boolean;
      active_proof_json: string | null;
      active_proof_sha256: string | null;
    } | null = null;
    let expectedVoidedTxs: string[] | undefined;

    if (isUndo) {
      const [snapRow] = await tx`
        SELECT committed_tx_id, world_sha256, npz_sha256, has_active_source, active_proof_json, active_proof_sha256
        FROM j7_iso_paired_snapshot
        WHERE save_lineage_id = ${CTX.saveLineageId} AND save_id = ${CTX.saveId} AND version = ${currentVersion}
      `;
      if (!snapRow) {
        throw new Error("missing_paired_snapshot");
      }
      const snapHasActive = Boolean(snapRow.has_active_source);
      const snapProofJson = snapRow.active_proof_json ? String(snapRow.active_proof_json) : null;
      const snapProofSha = snapRow.active_proof_sha256 ? String(snapRow.active_proof_sha256) : null;
      assertProofDigestPair(snapProofJson, snapProofSha, "paired_snapshot");
      if (snapHasActive && (snapProofJson === null || snapProofSha === null)) {
        throw new Error("missing_evidence: 配对快照标记存在活动来源但证明或摘要缺失");
      }

      pairedSnap = {
        committed_tx_id: String(snapRow.committed_tx_id),
        world_sha256: String(snapRow.world_sha256),
        npz_sha256: snapRow.npz_sha256 ? String(snapRow.npz_sha256) : null,
        has_active_source: snapHasActive,
        active_proof_json: snapProofJson,
        active_proof_sha256: snapProofSha,
      };
      const idxFile = activeFiles.find((f) => f.path === "events/index.json");
      expectedVoidedTxs = opts.overrideExpectedVoidsForTest ?? computeExpectedVoidedTxsFromLock(
        idxFile ? String(idxFile.content_b64) : undefined,
        pairedSnap.world_sha256,
        pairedSnap.committed_tx_id,
      );
      if (pairedSnap.active_proof_json) {
        const parsedOld = JSON.parse(pairedSnap.active_proof_json) as { j2TxStep: string };
        const oldTx = parsedOld.j2TxStep.split(".")[0]!;
        if (expectedVoidedTxs.includes(oldTx) || knownVoidedTxs.includes(oldTx)) {
          throw new Error(`paired_proof_conflicts_with_void_set: ${parsedOld.j2TxStep}`);
        }
      }
    }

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
          incomingProofJson: lockedProofJson,
          expectedProofSha256: lockedProofSha,
          knownVoidedTxs,
          expectedVoidedTxs: expectedVoidedTxs ?? null,
          expectActiveProof,
          failSink: Boolean(opts.failSink),
          rotateBytes: opts.rotateBytes ?? null,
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
        const actualVoids = probeRes.voided_txs ?? [];
        const actualSet = new Set(actualVoids);
        if (
          !expectedVoidedTxs ||
          actualVoids.length !== actualSet.size ||
          actualSet.size !== expectedVoidedTxs.length ||
          !expectedVoidedTxs.every((t) => actualSet.has(t))
        ) {
          throw new Error(`pg_void_set_mismatch: expected=${JSON.stringify(expectedVoidedTxs)}, actual=${JSON.stringify(actualVoids)}`);
        }
      }

      const nextProofJson = isUndo
        ? (pairedSnap?.active_proof_json ?? null)
        : (probeRes.active_proof_json ?? null);
      const nextProofSha = isUndo
        ? (pairedSnap?.active_proof_sha256 ?? null)
        : (probeRes.active_proof_sha256 ?? null);
      assertProofDigestPair(nextProofJson, nextProofSha, "next_save_state");

      const preWorldFile = activeFiles.find((f) => f.path === "world.json");
      const preNpzFile = activeFiles.find((f) => f.path === "abm_state.npz");
      const preWorldSha = preWorldFile ? sha256Hex(Buffer.from(String(preWorldFile.content_b64), "base64")) : "";
      const preNpzSha = preNpzFile ? sha256Hex(Buffer.from(String(preNpzFile.content_b64), "base64")) : null;

      const nextHasActiveSource = nextProofJson !== null;
      await tx`
        UPDATE j7_iso_save
        SET version = ${nextVersion},
            has_active_source = ${nextHasActiveSource},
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
        // 轮转生成的历史归档（events/arch-*.jsonl）保留在 PG 中并标为 is_old_archive=TRUE，下一次不再发送给引擎
        const markOldArchive = f.path.startsWith("events/arch-") && f.path.endsWith(".jsonl");
        await tx`
          INSERT INTO j7_iso_file (save_lineage_id, save_id, path, content_b64, sha256, size, is_old_archive)
          VALUES (${CTX.saveLineageId}, ${CTX.saveId}, ${f.path}, ${f.contentB64}, ${f.sha256}, ${f.size}, ${markOldArchive})
          ON CONFLICT (save_lineage_id, save_id, path) DO UPDATE
          SET content_b64 = EXCLUDED.content_b64, sha256 = EXCLUDED.sha256, size = EXCLUDED.size, is_old_archive = EXCLUDED.is_old_archive
        `;
      }

      if (!isUndo && opts.argv[0] !== "init") {
        const firstStep = probeRes.new_j2_step_ids?.[0] ?? "";
        const committedTxId = firstStep.split(".")[0] || `T${String(probeRes.high_watermark_tx_seq).padStart(6, "0")}`;
        await tx`
          INSERT INTO j7_iso_paired_snapshot (
            save_lineage_id, save_id, version, prev_version, committed_tx_id, world_sha256, npz_sha256, has_active_source, active_proof_json, active_proof_sha256, files_json
          ) VALUES (
            ${CTX.saveLineageId}, ${CTX.saveId}, ${nextVersion}, ${currentVersion}, ${committedTxId},
            ${preWorldSha}, ${preNpzSha}, ${Boolean(saveRow.has_active_source)}, ${lockedProofJson}, ${lockedProofSha},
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

      if (opts.terminateBackendBeforeCommit) {
        await opts.terminateBackendBeforeCommit();
      }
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

  if (opts.simulateDisconnectAfterCommit) {
    throw new Error("simulated_disconnect_after_commit");
  }
  return txResult;
}

async function seedEmptySave(sql: ReturnType<typeof createVerifiedPgClient>): Promise<void> {
  await sql`
    INSERT INTO j7_iso_save (save_lineage_id, save_id, epoch_id, version, active_proof_json, active_proof_sha256, high_watermark_tx_seq)
    VALUES (${CTX.saveLineageId}, ${CTX.saveId}, ${CTX.epochId}, 0, NULL, NULL, 0)
  `;
}

function runR3TargetRejectionChecks(): void {
  const reject = (fn: () => unknown) => {
    try {
      fn();
      return false;
    } catch {
      return true;
    }
  };
  check("R3 拒绝普通本机 postgres 库", reject(() => validateIsolatedPgTarget("postgres://127.0.0.1:5432/postgres", {})));
  check("R3 拒绝 URL 查询串改变连接或 schema", reject(() => validateIsolatedPgTarget("postgres://127.0.0.1:5432/xchao_j7_iso?options=-c%20search_path%3Dpublic", {})));
  check("R3 拒绝环境变量 PGDATABASE 覆盖", reject(() => validateIsolatedPgTarget("postgres://127.0.0.1:5432/xchao_j7_iso", { PGDATABASE: "postgres" })));
  check("R3 拒绝环境变量 PGOPTIONS 覆盖", reject(() => validateIsolatedPgTarget("postgres://127.0.0.1:5432/xchao_j7_iso", { PGOPTIONS: "-c search_path=public" })));
  check("R3 拒绝非回环地址", reject(() => validateIsolatedPgTarget("postgres://10.0.0.5:5432/xchao_j7_iso", {})));
}

async function runPresetNonEmptyTableNegativeCheck(
  sql: ReturnType<typeof createVerifiedPgClient>,
  verifySql: ReturnType<typeof createVerifiedPgClient>,
  target: ValidatedPgTarget,
): Promise<void> {
  // 在新空库上先确保确实为空，再人为预置含行的验收表以验证 verifyEmptyIsolatedDatabase 在任何 DDL 前拒绝并保留原行
  await verifyEmptyIsolatedDatabase(sql, target);
  await sql.unsafe(`
    CREATE TABLE j7_iso_save (
      save_lineage_id TEXT NOT NULL,
      save_id TEXT NOT NULL,
      sentinel TEXT NOT NULL
    );
    INSERT INTO j7_iso_save (save_lineage_id, save_id, sentinel) VALUES ('pre', 'pre_row', 'keep_me');
  `);
  let rejectedDirty = false;
  try {
    await verifyEmptyIsolatedDatabase(sql, target);
  } catch {
    rejectedDirty = true;
  }
  const [kept] = await verifySql`SELECT sentinel FROM j7_iso_save WHERE save_id = 'pre_row'`;
  check("R3 预置验收表且含行时在任何DDL前拒绝并保留原数据", rejectedDirty && kept?.sentinel === "keep_me");
  await sql.unsafe(`DROP TABLE j7_iso_save`);
}

async function prepareVerifiedAdminConnection(
  sql: ReturnType<typeof createVerifiedPgClient>,
  target: ValidatedPgTarget,
): Promise<{ adminSql: ReturnType<typeof createVerifiedPgClient>; adminTarget: ValidatedPgTarget } | null> {
  const rawAdminUrl = process.env.J7_PG_ADMIN_URL;
  if (!rawAdminUrl) {
    return null;
  }
  const adminTarget = validateIsolatedPgTarget(rawAdminUrl, process.env);
  if (
    adminTarget.database !== target.database ||
    adminTarget.port !== target.port ||
    adminTarget.host !== target.host
  ) {
    throw new Error(
      `admin_target_mismatch: J7_PG_ADMIN_URL (${adminTarget.host}:${adminTarget.port}/${adminTarget.database}) 必须与 DATABASE_URL (${target.host}:${target.port}/${target.database}) 指向同一个专用隔离库`,
    );
  }
  const adminSql = createVerifiedPgClient(adminTarget, 2);
  try {
    await verifyEmptyIsolatedDatabase(sql, target);
    await verifyEmptyIsolatedDatabase(adminSql, adminTarget);
    const [accInfo] = await sql`SELECT current_database() AS db, inet_server_port()::int AS port`;
    const [admInfo] = await adminSql`SELECT current_database() AS db, inet_server_port()::int AS port`;
    if (
      !accInfo ||
      !admInfo ||
      accInfo.db !== admInfo.db ||
      Number(accInfo.port) !== Number(admInfo.port)
    ) {
      throw new Error(
        `admin_target_mismatch: 服务端实际库或端口不一致 acc=${JSON.stringify(accInfo)}, adm=${JSON.stringify(admInfo)}`,
      );
    }
    return { adminSql, adminTarget };
  } catch (err) {
    await adminSql.end({ timeout: 5 }).catch(() => {});
    throw err;
  }
}

async function runTwoRoleHiddenTableNegativeCheck(
  sql: ReturnType<typeof createVerifiedPgClient>,
  target: ValidatedPgTarget,
  adminCtx: { adminSql: ReturnType<typeof createVerifiedPgClient>; adminTarget: ValidatedPgTarget } | null,
): Promise<void> {
  if (!adminCtx) {
    console.log("SKIP R3 两角色不可见表负例（未设置 J7_PG_ADMIN_URL）");
    return;
  }
  const { adminSql, adminTarget } = adminCtx;
  let createdHiddenSchema = false;
  try {
    // 使用已核实的同一专用空库管理/验收连接，先确认起始库为空再创建夹具
    await verifyEmptyIsolatedDatabase(sql, target);
    await verifyEmptyIsolatedDatabase(adminSql, adminTarget);
    await adminSql.unsafe(`
      CREATE SCHEMA j7_hidden_schema;
    `);
    createdHiddenSchema = true;
    await adminSql.unsafe(`
      REVOKE ALL ON SCHEMA j7_hidden_schema FROM PUBLIC;
      CREATE TABLE j7_hidden_schema.hidden_tbl (
        id INTEGER PRIMARY KEY,
        sentinel TEXT NOT NULL
      );
      INSERT INTO j7_hidden_schema.hidden_tbl (id, sentinel) VALUES (1, 'keep_hidden_row');
    `);

    const visibleInInfoSchema = await sql`
      SELECT table_schema, table_name FROM information_schema.tables
      WHERE table_schema = 'j7_hidden_schema'
    `;
    let rejectedByGate = false;
    try {
      await verifyEmptyIsolatedDatabase(sql, target);
    } catch (err) {
      rejectedByGate = String(err).includes("拒绝在非空库上运行");
    }
    const [keptRow] = await adminSql`SELECT sentinel FROM j7_hidden_schema.hidden_tbl WHERE id = 1`;
    check(
      "R3 两角色下对验收角色不可见的既有表在DDL前被pg_catalog拒绝且原行保留",
      visibleInInfoSchema.length === 0 && rejectedByGate && keptRow?.sentinel === "keep_hidden_row",
    );
  } finally {
    if (createdHiddenSchema) {
      await adminSql.unsafe(`DROP SCHEMA j7_hidden_schema CASCADE`).catch(() => {});
    }
  }
}

async function runR3aExistingSameNameSchemaNegativeCheck(
  sql: ReturnType<typeof createVerifiedPgClient>,
  target: ValidatedPgTarget,
  adminCtx: { adminSql: ReturnType<typeof createVerifiedPgClient>; adminTarget: ValidatedPgTarget } | null,
): Promise<void> {
  if (!adminCtx) {
    console.log("SKIP R3a 预置同名 schema 负例（未设置 J7_PG_ADMIN_URL）");
    return;
  }
  const { adminSql, adminTarget } = adminCtx;
  let createdByFixture = false;
  try {
    await verifyEmptyIsolatedDatabase(sql, target);
    await verifyEmptyIsolatedDatabase(adminSql, adminTarget);
    await adminSql.unsafe(`
      CREATE SCHEMA j7_hidden_schema;
      CREATE TABLE j7_hidden_schema.existing_tbl (sentinel TEXT NOT NULL);
      INSERT INTO j7_hidden_schema.existing_tbl (sentinel) VALUES ('keep_preexisting_row');
    `);
    createdByFixture = true;

    let rejectedWithEmptyReason = false;
    try {
      await runTwoRoleHiddenTableNegativeCheck(sql, target, adminCtx);
    } catch (err) {
      rejectedWithEmptyReason = String(err).includes("拒绝在非空库上运行");
    }
    const [kept] = await adminSql`SELECT sentinel FROM j7_hidden_schema.existing_tbl`;
    check(
      "R3a 预先存在同名 schema 且含行时按非空原因拒绝且保留 schema 与原行",
      rejectedWithEmptyReason && kept?.sentinel === "keep_preexisting_row",
    );
  } finally {
    if (createdByFixture) {
      await adminSql.unsafe(`DROP SCHEMA j7_hidden_schema CASCADE`).catch(() => {});
    }
  }
}

async function runR3bSimilarSystemNameSchemaNegativeCheck(
  sql: ReturnType<typeof createVerifiedPgClient>,
  verifySql: ReturnType<typeof createVerifiedPgClient>,
  target: ValidatedPgTarget,
): Promise<void> {
  await verifyEmptyIsolatedDatabase(sql, target);
  // 1. 真实会话临时表（pg_temp_<pid>）应被正常系统对象排除，不误报非空
  await sql.unsafe(`CREATE TEMP TABLE j7_tmp_probe (id INT);`);
  await verifyEmptyIsolatedDatabase(sql, target);
  await sql.unsafe(`DROP TABLE pg_temp.j7_tmp_probe;`);

  // 2. 与系统 schema 相似（可被 LIKE 'pg_temp_%' / 'pg_toast%' 误匹配）的普通 schema 必须触发拒绝且保留原行
  let createdSimilar = false;
  try {
    await sql.unsafe(`
      CREATE SCHEMA pgxtemp_1;
      CREATE TABLE pgxtemp_1.tbl (sentinel TEXT NOT NULL);
      INSERT INTO pgxtemp_1.tbl (sentinel) VALUES ('keep_similar_name_row');
      CREATE SCHEMA pgxtoast_user;
      CREATE TABLE pgxtoast_user.tbl (sentinel TEXT NOT NULL);
      INSERT INTO pgxtoast_user.tbl (sentinel) VALUES ('keep_toast_similar_row');
    `);
    createdSimilar = true;

    let rejectedSimilar = false;
    try {
      await verifyEmptyIsolatedDatabase(sql, target);
    } catch (err) {
      rejectedSimilar = String(err).includes("拒绝在非空库上运行");
    }
    const [kept1] = await verifySql`SELECT sentinel FROM pgxtemp_1.tbl`;
    const [kept2] = await verifySql`SELECT sentinel FROM pgxtoast_user.tbl`;
    check(
      "R3b 相似名称普通 schema 触发空库门禁拒绝且原行保留",
      rejectedSimilar && kept1?.sentinel === "keep_similar_name_row" && kept2?.sentinel === "keep_toast_similar_row",
    );
  } finally {
    if (createdSimilar) {
      await sql.unsafe(`DROP SCHEMA IF EXISTS pgxtemp_1 CASCADE; DROP SCHEMA IF EXISTS pgxtoast_user CASCADE;`).catch(() => {});
    }
  }
}

async function main(): Promise<void> {
  runR3TargetRejectionChecks();
  const target = validateIsolatedPgTarget(process.env.DATABASE_URL, process.env);
  const sql = createVerifiedPgClient(target, 6);
  const verifySql = createVerifiedPgClient(target, 2);
  let adminCtx: { adminSql: ReturnType<typeof createVerifiedPgClient>; adminTarget: ValidatedPgTarget } | null = null;

  try {
    // 任何夹具创建或清理前，先核实验收与管理连接指向同一专用空库
    adminCtx = await prepareVerifiedAdminConnection(sql, target);
    await verifyEmptyIsolatedDatabase(sql, target);
    await runR3aExistingSameNameSchemaNegativeCheck(sql, target, adminCtx);
    await runR3bSimilarSystemNameSchemaNegativeCheck(sql, verifySql, target);
    await runTwoRoleHiddenTableNegativeCheck(sql, target, adminCtx);
    await runPresetNonEmptyTableNegativeCheck(sql, verifySql, target);
    await verifyEmptyIsolatedDatabase(sql, target);
    await setupTables(sql);
    await seedEmptySave(sql);

    // 0. R2 正例：真的无活动来源时，init 后直接 act 正常提交且无归属，随后撤销恢复初始态
    const rInit = await executeIsolatedPgTx(sql, { requestKey: "req-init", expectedVersion: 0, argv: ["init"] });
    check("真PG初始化提交成功", rInit.committedVersion === 1);

    const rNoSrcAct = await executeIsolatedPgTx(sql, {
      requestKey: "req-nosrc-act",
      expectedVersion: 1,
      argv: ["act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "顾惜珠", "--seed", "1"],
    });
    check("R2 真实无活动来源正例允许提交且无归属", rNoSrcAct.committedVersion === 2 && (rNoSrcAct.probe.attributions?.length ?? 0) === 0);

    const rUndoNoSrc = await executeIsolatedPgTx(sql, { requestKey: "req-undo-nosrc", expectedVersion: 2, argv: ["undo"] });
    check("撤销无活动来源推进回到 version 3 且无活动证明", rUndoNoSrc.committedVersion === 3);

    // 1. 第一灾 T000003.2 出生 -> R2 证明与摘要双置空负例 -> 同旬第二灾 -> R1/R2 -> undo/redo/settle
    const rEv1 = await executeIsolatedPgTx(sql, { requestKey: "req-ev1", expectedVersion: 3, argv: ["event", "--seed", "38"] });
    check("真PG第一灾 T000003.2 出生", rEv1.probe.births?.[0]?.authorityKey.j2TxStep === "T000003.2");

    // R2 负例：已记录为活动来源时，将锁内行上的证明与摘要一同置空 -> 必须拒绝，版本/文件/请求结果/归属保持原样
    const [snapBeforeNull] = await verifySql`SELECT version, active_proof_json, active_proof_sha256 FROM j7_iso_save WHERE save_id = ${CTX.saveId}`;
    const [preNullWorld] = await verifySql`SELECT sha256 FROM j7_iso_file WHERE save_id = ${CTX.saveId} AND path = 'world.json'`;
    const preNullAttrCount = Number((await verifySql`SELECT count(*)::int AS n FROM j7_iso_attribution`)[0]!.n);
    await sql`UPDATE j7_iso_save SET active_proof_json = NULL, active_proof_sha256 = NULL WHERE save_id = ${CTX.saveId}`;
    let bothNullCaught = false;
    try {
      await executeIsolatedPgTx(sql, {
        requestKey: "req-r2-both-null",
        expectedVersion: Number(snapBeforeNull!.version),
        argv: ["act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "顾惜珠", "--seed", "1"],
      });
    } catch (e) {
      bothNullCaught = String(e).includes("missing_evidence");
    }
    const [afterNullSave] = await verifySql`SELECT version FROM j7_iso_save WHERE save_id = ${CTX.saveId}`;
    const [afterNullWorld] = await verifySql`SELECT sha256 FROM j7_iso_file WHERE save_id = ${CTX.saveId} AND path = 'world.json'`;
    const [afterNullDedup] = await verifySql`SELECT count(*)::int AS n FROM j7_iso_request_dedup WHERE request_key = 'req-r2-both-null'`;
    const afterNullAttrCount = Number((await verifySql`SELECT count(*)::int AS n FROM j7_iso_attribution`)[0]!.n);
    check(
      "R2 活动来源失去证明与摘要时拒绝且版本/文件/请求/归属零变化",
      bothNullCaught &&
        Number(afterNullSave!.version) === Number(snapBeforeNull!.version) &&
        afterNullWorld!.sha256 === preNullWorld!.sha256 &&
        Number(afterNullDedup!.n) === 0 &&
        afterNullAttrCount === preNullAttrCount,
    );
    await sql`
      UPDATE j7_iso_save
      SET active_proof_json = ${snapBeforeNull!.active_proof_json},
          active_proof_sha256 = ${snapBeforeNull!.active_proof_sha256}
      WHERE save_id = ${CTX.saveId}
    `;

    const rEv2 = await executeIsolatedPgTx(sql, { requestKey: "req-ev2", expectedVersion: 4, argv: ["event", "--seed", "59"] });
    check("真PG同旬第二灾 T000004.2 出生", rEv2.probe.births?.[0]?.authorityKey.j2TxStep === "T000004.2");

    // R1 负例：错误期望作废集合（与恢复旧链冲突 T000003 / 错误事务 T000099）-> 均必须拒绝并回滚，版本与审计不变
    let conflictVoidCaught = false;
    try {
      await executeIsolatedPgTx(sql, {
        requestKey: "req-undo-conflict-void",
        expectedVersion: 5,
        argv: ["undo"],
        overrideExpectedVoidsForTest: ["T000003"],
      });
    } catch (e) {
      conflictVoidCaught = String(e).includes("paired_proof_conflicts_with_void_set");
    }
    check("R1 与旧链冲突的期望作废集合被拒绝", conflictVoidCaught);

    let wrongVoidCaught = false;
    try {
      await executeIsolatedPgTx(sql, {
        requestKey: "req-undo-wrong-void",
        expectedVersion: 5,
        argv: ["undo"],
        overrideExpectedVoidsForTest: ["T000099"],
      });
    } catch (e) {
      wrongVoidCaught = String(e).includes("void_set_mismatch");
    }
    check("R1 错误期望作废集合被拒绝", wrongVoidCaught);
    check("R1 拒绝后版本/证明/审计零部分写入", Number((await verifySql`SELECT version FROM j7_iso_save WHERE save_id = ${CTX.saveId}`)[0]!.version) === 5 && Number((await verifySql`SELECT count(*)::int AS n FROM j7_iso_proof_audit WHERE voided = TRUE`)[0]!.n) === 0);

    const rUndoNew = await executeIsolatedPgTx(sql, { requestKey: "req-undo-new", expectedVersion: 5, argv: ["undo"] });
    check("真PG撤掉新灾恢复旧链 T000003.2", JSON.parse(String((await verifySql`SELECT active_proof_json FROM j7_iso_save WHERE save_id = ${CTX.saveId}`)[0]!.active_proof_json)).j2TxStep === "T000003.2");
    check("撤销保留作废审计行", Number((await verifySql`SELECT count(*)::int AS n FROM j7_iso_proof_audit WHERE j2_tx_step = 'T000004.2' AND voided = TRUE`)[0]!.n) === 1);
    check("撤销未回退高水位", rUndoNew.probe.high_watermark_tx_seq >= 4);

    const rRedo = await executeIsolatedPgTx(sql, { requestKey: "req-redo", expectedVersion: 6, argv: ["event", "--seed", "59"] });
    check("真PG重做分配新步号 T000005.2", rRedo.probe.births?.[0]?.authorityKey.j2TxStep === "T000005.2");

    const rAct = await executeIsolatedPgTx(sql, {
      requestKey: "req-act1",
      expectedVersion: 7,
      argv: ["act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "顾惜珠", "--seed", "1"],
    });
    check("真PG结算归属到 T000005.2", rAct.probe.attributions?.[0]?.sourceKey.j2TxStep === "T000005.2");

    await executeIsolatedPgTx(sql, { requestKey: "req-undo-settle", expectedVersion: 8, argv: ["undo"] });
    const [afterUndoSettleSave] = await verifySql`SELECT active_proof_json, version FROM j7_iso_save WHERE save_id = ${CTX.saveId}`;
    check("只撤结算不改变原始灾害身份 T000005.2", JSON.parse(String(afterUndoSettleSave!.active_proof_json)).j2TxStep === "T000005.2");
    check("作废结算归属保留审计", Number((await verifySql`SELECT count(*)::int AS n FROM j7_iso_attribution WHERE voided = TRUE`)[0]!.n) === 1);

    // R2 负例：PG 约束禁止证明或摘要单列为空
    let pairCheckCaught = false;
    try {
      await sql`UPDATE j7_iso_save SET active_proof_sha256 = NULL WHERE save_id = ${CTX.saveId}`;
    } catch {
      pairCheckCaught = true;
    }
    check("R2 数据库约束拒绝有证明无摘要单列为空", pairCheckCaught);

    const verBeforeFaults = Number(afterUndoSettleSave!.version);
    const [preWorldRow] = await verifySql`SELECT sha256 FROM j7_iso_file WHERE save_id = ${CTX.saveId} AND path = 'world.json'`;

    // 2. 注入引擎 J2 写失败 -> PG 事务回滚，版本与文件不变
    let j2FailCaught = false;
    try {
      await executeIsolatedPgTx(sql, {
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
      await executeIsolatedPgTx(sql, {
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

    // 4. R4：真实 PG 提交前连接强断（pg_terminate_backend）-> 验证完全回滚
    const dropSql = createVerifiedPgClient(target, 1);
    let dropCaught = false;
    try {
      await executeIsolatedPgTx(dropSql, {
        requestKey: "req-drop-before-commit",
        expectedVersion: verBeforeFaults,
        argv: ["act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "顾惜珠", "--seed", "2"],
        terminateBackendBeforeCommit: async () => {
          const [pidRow] = await verifySql`
            SELECT pid FROM pg_stat_activity
            WHERE datname = ${target.database} AND state = 'idle in transaction' AND pid <> pg_backend_pid()
            ORDER BY state_change DESC LIMIT 1
          `;
          if (pidRow) {
            await verifySql`SELECT pg_terminate_backend(${Number(pidRow.pid)})`;
          } else {
            await dropSql.end({ timeout: 0 });
          }
        },
      });
    } catch {
      dropCaught = true;
    } finally {
      await dropSql.end({ timeout: 1 }).catch(() => {});
    }
    check("R4 提交前真实连接断开触发异常", dropCaught);
    check("R4 提交前断开后版本与去重表零残留", Number((await verifySql`SELECT version FROM j7_iso_save WHERE save_id = ${CTX.saveId}`)[0]!.version) === verBeforeFaults && Number((await verifySql`SELECT count(*)::int AS n FROM j7_iso_request_dedup WHERE request_key = 'req-drop-before-commit'`)[0]!.n) === 0);

    // 5. R4：真 PG 轮转后旧归档留存（is_old_archive = TRUE）且下一笔不发送给引擎
    let curVer = verBeforeFaults;
    let rotatedArchivePaths: string[] = [];
    for (let step = 0; step < 3; step++) {
      const rRot = await executeIsolatedPgTx(sql, {
        requestKey: `req-rot-${step}`,
        expectedVersion: curVer,
        argv: ["act", "--type", "拨款", "--target", "E04", "--amount", "2", "--actor", "顾惜珠", "--seed", String(10 + step)],
        rotateBytes: 1024,
      });
      curVer = rRot.committedVersion;
      if (rRot.probe.new_arch_files.length > 0) {
        rotatedArchivePaths = rRot.probe.new_arch_files.map((name) => `events/${name}`);
      }
    }
    check("R4 真PG触发J2归档轮转", rotatedArchivePaths.length >= 1);
    const oldArchRows = await verifySql`
      SELECT path, sha256, is_old_archive FROM j7_iso_file
      WHERE save_id = ${CTX.saveId} AND is_old_archive = TRUE
    `;
    check("R4 旧归档以 is_old_archive=TRUE 留存PG", oldArchRows.length >= 1);

    const rAfterRot = await executeIsolatedPgTx(sql, {
      requestKey: "req-after-rot",
      expectedVersion: curVer,
      argv: ["act", "--type", "拨款", "--target", "E04", "--amount", "2", "--actor", "顾惜珠", "--seed", "77"],
    });
    curVer = rAfterRot.committedVersion;
    const sentArchs = rAfterRot.probe.input_files.filter((p) => p.startsWith("events/arch-"));
    check("R4 下一笔故意不发送旧归档且仍正确归属", sentArchs.length === 0 && rAfterRot.probe.attributions?.[0]?.sourceKey.j2TxStep === "T000005.2");
    const oldArchRowsAfter = await verifySql`
      SELECT path, sha256 FROM j7_iso_file
      WHERE save_id = ${CTX.saveId} AND is_old_archive = TRUE
    `;
    check("R4 下一笔提交后旧归档在PG原样保留", oldArchRowsAfter.length === oldArchRows.length);

    // 6. R4：已提交但结果丢失（客户端断线）后的同键重送
    const lostKey = "req-lost-after-commit";
    const lostArgv = ["act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "顾惜珠", "--seed", "88"];
    let lostCaught = false;
    try {
      await executeIsolatedPgTx(sql, {
        requestKey: lostKey,
        expectedVersion: curVer,
        argv: lostArgv,
        simulateDisconnectAfterCommit: true,
      });
    } catch (e) {
      lostCaught = String(e).includes("simulated_disconnect_after_commit");
    }
    check("R4 模拟提交后响应丢失", lostCaught);
    const replayLost = await executeIsolatedPgTx(sql, {
      requestKey: lostKey,
      expectedVersion: curVer,
      argv: lostArgv,
    });
    check("R4 已提交后同键同载荷重送返回原结果且版本只增一次", replayLost.replayed === true && replayLost.committedVersion === curVer + 1 && Number((await verifySql`SELECT version FROM j7_iso_save WHERE save_id = ${CTX.saveId}`)[0]!.version) === curVer + 1);
    curVer = replayLost.committedVersion;

    // 7. 注入撤销缺证（删掉配对快照）-> 拒绝提交
    await sql`DELETE FROM j7_iso_paired_snapshot WHERE save_id = ${CTX.saveId} AND version = ${curVer}`;
    let undoMissingSnapCaught = false;
    try {
      await executeIsolatedPgTx(sql, { requestKey: "req-undo-nosnap", expectedVersion: curVer, argv: ["undo"] });
    } catch (e) {
      undoMissingSnapCaught = String(e).includes("missing_paired_snapshot");
    }
    check("撤销缺少配对快照被拒绝", undoMissingSnapCaught);

    // 8. 相同请求并发（FOR UPDATE 锁与去重）+ 同键异载荷 + 同版本竞争
    const concKey = "req-conc-same";
    const concArgv = ["act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "顾惜珠", "--seed", "4"];
    const [c1, c2] = await Promise.all([
      executeIsolatedPgTx(sql, { requestKey: concKey, expectedVersion: curVer, argv: concArgv, sleepBeforeEngineMs: 80 }),
      executeIsolatedPgTx(sql, { requestKey: concKey, expectedVersion: curVer, argv: concArgv }),
    ]);
    check("相同请求并发只有一个执行且另一个幂等重放", c1.replayed !== c2.replayed && c1.committedVersion === c2.committedVersion);

    let conflictCaught = false;
    try {
      await executeIsolatedPgTx(sql, {
        requestKey: concKey,
        expectedVersion: curVer,
        argv: ["act", "--type", "拨款", "--target", "E04", "--amount", "6", "--actor", "顾惜珠", "--seed", "4"],
      });
    } catch (e) {
      conflictCaught = String(e).includes("conflict_payload");
    }
    check("同键异载荷拒绝 conflict_payload", conflictCaught);

    const raceVer = c1.committedVersion;
    const raceResults = await Promise.allSettled([
      executeIsolatedPgTx(sql, { requestKey: "req-race-a", expectedVersion: raceVer, argv: concArgv, sleepBeforeEngineMs: 60 }),
      executeIsolatedPgTx(sql, { requestKey: "req-race-b", expectedVersion: raceVer, argv: concArgv }),
    ]);
    check("不同键并发竞争同版本一胜一拒", raceResults.filter((r) => r.status === "fulfilled").length === 1 && raceResults.filter((r) => r.status === "rejected").length === 1);

    // 9. 清理后零残留验证（独立连接核验）
    await cleanupTables(sql);
    const leftTables = await verifySql`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name LIKE 'j7_iso_%'
    `;
    check("清理后测试表零残留", leftTables.length === 0);

    console.log(`\n全部 ${checks}/${checks} 项真 PG 断言通过`);
  } finally {
    if (adminCtx) {
      await adminCtx.adminSql.end({ timeout: 5 }).catch(() => {});
    }
    await sql.end({ timeout: 5 });
    await verifySql.end({ timeout: 5 });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
