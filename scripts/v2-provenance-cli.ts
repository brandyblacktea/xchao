import { pathToFileURL } from "node:url";

import { and, asc, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import type { Db } from "@/db";
import * as schema from "@/db/schema";
import { loadFiles } from "@/engine-client/dir";
import { VERSION_BINDING_PATH, verifyReadOnlyStatusBinding } from "@/engine-client/v2/binding";
import { STATE_DELTA_V2_UUID_RE, StateDeltaV2Error } from "@/engine-client/v2/protocol";
import {
  findProvenanceKeyBytes,
  issueVersionBindingProvenanceInTx,
  requireProvenanceKeyring,
  revokeActiveVersionBindingProvenanceInTx,
  rotateActiveProvenanceKeyInTx,
  type ProvenanceKeyring,
  type VersionBindingProvenanceRow,
} from "@/engine-client/v2/provenance";
import { redactLog, ambientSecrets } from "@/lib/redact";
import { inspectSave } from "@/lib/versioning/inspector";
import { getEngineManifest } from "@/lib/versioning/manifest";
import type { EngineManifest } from "@/lib/versioning/schema";

export type BackfillItemOutcome =
  | "would_issue"
  | "issued"
  | "skipped_archived"
  | "skipped_already_active"
  | "skipped_revoked"
  | "skipped_unbound"
  | "rejected_invalid";

export interface BackfillSaveResult {
  readonly saveId: string;
  readonly userId: string;
  readonly outcome: BackfillItemOutcome;
  readonly artifactId?: string;
  readonly provenanceId?: string;
  readonly reason?: string;
}

export interface BackfillReport {
  readonly dryRun: boolean;
  readonly scanned: number;
  readonly eligible: number;
  readonly issued: number;
  readonly skipped: number;
  readonly rejected: number;
  readonly items: readonly BackfillSaveResult[];
}

export interface BackfillOptions {
  readonly keyring: ProvenanceKeyring;
  readonly dryRun?: boolean;
  readonly saveId?: string;
  readonly userId?: string;
  readonly issuedBy?: string;
  readonly limit?: number;
  readonly rootDir?: string;
  readonly manifest?: EngineManifest;
}

export interface RevokeOptions {
  readonly userId: string;
  readonly saveId: string;
  readonly reason: string;
}

export interface RotateOptions {
  readonly keyring: ProvenanceKeyring;
  readonly oldKeyId: string;
  readonly dryRun?: boolean;
  readonly batchSize?: number;
  readonly limit?: number;
  readonly issuedBy?: string;
}

export interface RotateReport {
  readonly dryRun: boolean;
  readonly oldKeyId: string;
  readonly newKeyId: string;
  readonly matched: number;
  readonly rotated: number;
  readonly remainingOldKeyActive: number;
  readonly failed: ReadonlyArray<{ readonly rowId: string; readonly saveId: string; readonly reason: string }>;
}

/**
 * 受控离线补签核心流程：
 * - 默认 dryRun=true（零数据库写入）；
 * - 逐档核验归属、未软归档、V1 version_binding 签名、engine_manifest、磁盘树摘要与 T03 结构完整性；
 * - 对曾显式 revoked 或已有 active 授权的存档一律跳过（绝不自动复活已撤销授权）。
 */
export async function runBackfillProvenance(
  db: Db,
  options: BackfillOptions,
): Promise<BackfillReport> {
  const dryRun = options.dryRun ?? true;
  const issuedBy = (options.issuedBy ?? "operator_backfill").trim();
  if (issuedBy.length === 0 || Buffer.byteLength(issuedBy, "utf8") > 64) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "issuedBy 必须为 1–64 字节非空字符串");
  }
  if (options.saveId && !STATE_DELTA_V2_UUID_RE.test(options.saveId)) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "saveId 不是合法 UUID");
  }
  if (options.userId && !STATE_DELTA_V2_UUID_RE.test(options.userId)) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "userId 不是合法 UUID");
  }

  const manifest = options.manifest ?? getEngineManifest();
  const rootDir = options.rootDir ?? process.cwd();

  const conditions = [];
  if (options.saveId) conditions.push(eq(schema.save.id, options.saveId));
  if (options.userId) conditions.push(eq(schema.save.userId, options.userId));

  const baseQuery = db
    .select({
      id: schema.save.id,
      userId: schema.save.userId,
      version: schema.save.version,
      rulesVersion: schema.save.rulesVersion,
      archived: schema.save.archived,
    })
    .from(schema.save)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(asc(schema.save.createdAt));

  const saves =
    typeof options.limit === "number" && options.limit > 0
      ? await baseQuery.limit(options.limit)
      : await baseQuery;

  const items: BackfillSaveResult[] = [];
  let eligible = 0;
  let issued = 0;
  let skipped = 0;
  let rejected = 0;

  for (const candidate of saves) {
    if (candidate.archived) {
      skipped += 1;
      items.push({
        saveId: candidate.id,
        userId: candidate.userId,
        outcome: "skipped_archived",
        reason: "存档已软归档（archived=true）",
      });
      continue;
    }

    const result = await db.transaction<BackfillSaveResult>(async (tx) => {
      const [lockedSave] = await tx
        .select({
          id: schema.save.id,
          userId: schema.save.userId,
          version: schema.save.version,
          rulesVersion: schema.save.rulesVersion,
          archived: schema.save.archived,
        })
        .from(schema.save)
        .where(and(eq(schema.save.id, candidate.id), eq(schema.save.userId, candidate.userId)))
        .for(dryRun ? "share" : "update");

      if (!lockedSave || lockedSave.archived) {
        return {
          saveId: candidate.id,
          userId: candidate.userId,
          outcome: "skipped_archived",
          reason: "存档不存在或已软归档",
        };
      }

      const existingRows = await tx
        .select({
          id: schema.versionBindingProvenance.id,
          status: schema.versionBindingProvenance.status,
        })
        .from(schema.versionBindingProvenance)
        .where(
          and(
            eq(schema.versionBindingProvenance.userId, lockedSave.userId),
            eq(schema.versionBindingProvenance.saveId, lockedSave.id),
            inArray(schema.versionBindingProvenance.status, ["active", "revoked"]),
          ),
        );

      if (existingRows.some((r) => r.status === "active")) {
        return {
          saveId: lockedSave.id,
          userId: lockedSave.userId,
          outcome: "skipped_already_active",
          reason: "存档已存在 active 持久授权",
        };
      }
      if (existingRows.some((r) => r.status === "revoked")) {
        return {
          saveId: lockedSave.id,
          userId: lockedSave.userId,
          outcome: "skipped_revoked",
          reason: "存档存在 revoked 记录，禁止通过批量补签自动恢复",
        };
      }

      const files = await loadFiles(tx, lockedSave.id, [
        VERSION_BINDING_PATH,
        "world.json",
        "abm_state.npz",
      ]);
      const bindingBytes = files[VERSION_BINDING_PATH] ?? null;
      if (!bindingBytes) {
        return {
          saveId: lockedSave.id,
          userId: lockedSave.userId,
          outcome: "skipped_unbound",
          reason: "无 system/version_binding.json（无绑定旧档或导入档），禁止补签",
        };
      }

      let verified: ReturnType<typeof verifyReadOnlyStatusBinding>;
      try {
        verified = verifyReadOnlyStatusBinding({
          saveId: lockedSave.id,
          userId: lockedSave.userId,
          saveVersion: lockedSave.version,
          bindingBytes,
          manifest,
          rootDir,
          // 离线受控补签前置检查阶段仅验 V1 完整性、归属、manifest 与树摘要
          provenanceVerifier: () => true,
        });
      } catch (err) {
        return {
          saveId: lockedSave.id,
          userId: lockedSave.userId,
          outcome: "rejected_invalid",
          reason: err instanceof Error ? err.message : String(err),
        };
      }

      const worldBytes = files["world.json"];
      if (!worldBytes) {
        return {
          saveId: lockedSave.id,
          userId: lockedSave.userId,
          outcome: "rejected_invalid",
          artifactId: verified.artifact.artifactId,
          reason: "缺少 world.json，T03 结构完整性不通过",
        };
      }

      const npzBytes = files["abm_state.npz"];
      const report = inspectSave({
        saveId: lockedSave.id,
        userId: lockedSave.userId,
        declaredRef: lockedSave.rulesVersion,
        files: {
          "world.json": worldBytes,
          ...(npzBytes ? { "abm_state.npz": npzBytes } : {}),
          [VERSION_BINDING_PATH]: bindingBytes,
        },
        targetArtifactId: verified.artifact.artifactId,
        manifest,
        provenanceVerifier: () => true,
      });

      if (
        report.verdict === "BLOCKED" ||
        report.profile.ruleMode === "invalid" ||
        report.profile.orgMode === "corrupted" ||
        report.profile.abmMode === "corrupted" ||
        report.profile.structuralCompatibility === "corrupted"
      ) {
        return {
          saveId: lockedSave.id,
          userId: lockedSave.userId,
          outcome: "rejected_invalid",
          artifactId: verified.artifact.artifactId,
          reason: `T03 结构核验不通过（verdict=${report.verdict}）`,
        };
      }

      if (dryRun) {
        return {
          saveId: lockedSave.id,
          userId: lockedSave.userId,
          outcome: "would_issue",
          artifactId: verified.artifact.artifactId,
        };
      }

      const row = await issueVersionBindingProvenanceInTx(tx, {
        keyring: options.keyring,
        userId: lockedSave.userId,
        saveId: lockedSave.id,
        originKind: "controlled_backfill",
        issuedBy,
        binding: verified.binding,
        bindingBytes,
      });
      return {
        saveId: lockedSave.id,
        userId: lockedSave.userId,
        outcome: "issued",
        artifactId: verified.artifact.artifactId,
        provenanceId: row.id,
      };
    });

    items.push(result);
    if (result.outcome === "would_issue" || result.outcome === "issued") {
      eligible += 1;
      if (result.outcome === "issued") issued += 1;
    } else if (result.outcome === "rejected_invalid") {
      rejected += 1;
    } else {
      skipped += 1;
    }
  }

  return {
    dryRun,
    scanned: saves.length,
    eligible,
    issued,
    skipped,
    rejected,
    items,
  };
}

/** 受控即时撤销：仅更新 version_binding_provenance，不碰业务五表。 */
export async function runRevokeProvenance(
  db: Db,
  options: RevokeOptions,
): Promise<{ revoked: boolean; row: VersionBindingProvenanceRow | null }> {
  if (!STATE_DELTA_V2_UUID_RE.test(options.userId) || !STATE_DELTA_V2_UUID_RE.test(options.saveId)) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "userId 与 saveId 必须是合法 UUID");
  }
  const row = await db.transaction((tx) =>
    revokeActiveVersionBindingProvenanceInTx(tx, {
      userId: options.userId,
      saveId: options.saveId,
      reason: options.reason,
    }),
  );
  return { revoked: row !== null, row };
}

/** 主备双密钥轮换重签：将 active 且 key_id=oldKeyId 的记录按批原子换签为当前 primary.keyId。 */
export async function runRotateProvenance(
  db: Db,
  options: RotateOptions,
): Promise<RotateReport> {
  const dryRun = options.dryRun ?? true;
  const oldKeyId = options.oldKeyId.trim();
  if (oldKeyId.length === 0) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "必须指定 --old-key-id");
  }
  if (oldKeyId === options.keyring.primary.keyId) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "oldKeyId 不可等于当前主密钥 V2_PROVENANCE_KEY_ID");
  }
  if (!findProvenanceKeyBytes(options.keyring, oldKeyId)) {
    throw new StateDeltaV2Error(
      "INVALID_BINDING",
      `当前 keyring 未配置备用核验密钥 ${oldKeyId}（需设于 V2_PROVENANCE_PREV_*）`,
    );
  }

  const batchSize = Math.max(1, Math.min(500, options.batchSize ?? 100));
  const issuedBy = (options.issuedBy ?? "operator_rotate").trim();

  const matchingRows = await db
    .select({
      id: schema.versionBindingProvenance.id,
      saveId: schema.versionBindingProvenance.saveId,
    })
    .from(schema.versionBindingProvenance)
    .where(
      and(
        eq(schema.versionBindingProvenance.status, "active"),
        eq(schema.versionBindingProvenance.keyId, oldKeyId),
      ),
    )
    .orderBy(asc(schema.versionBindingProvenance.issuedAt));

  const targetRows =
    typeof options.limit === "number" && options.limit > 0
      ? matchingRows.slice(0, options.limit)
      : matchingRows;

  if (dryRun) {
    return {
      dryRun: true,
      oldKeyId,
      newKeyId: options.keyring.primary.keyId,
      matched: targetRows.length,
      rotated: 0,
      remainingOldKeyActive: matchingRows.length,
      failed: [],
    };
  }

  let rotated = 0;
  const failed: Array<{ rowId: string; saveId: string; reason: string }> = [];

  for (let i = 0; i < targetRows.length; i += batchSize) {
    const batch = targetRows.slice(i, i + batchSize);
    for (const row of batch) {
      try {
        await db.transaction((tx) =>
          rotateActiveProvenanceKeyInTx(tx, {
            keyring: options.keyring,
            rowId: row.id,
            issuedBy,
          }),
        );
        rotated += 1;
      } catch (err) {
        failed.push({
          rowId: row.id,
          saveId: row.saveId,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  const remaining = await db
    .select({ id: schema.versionBindingProvenance.id })
    .from(schema.versionBindingProvenance)
    .where(
      and(
        eq(schema.versionBindingProvenance.status, "active"),
        eq(schema.versionBindingProvenance.keyId, oldKeyId),
      ),
    );

  return {
    dryRun: false,
    oldKeyId,
    newKeyId: options.keyring.primary.keyId,
    matched: targetRows.length,
    rotated,
    remainingOldKeyActive: remaining.length,
    failed,
  };
}

function parseCliArgs(argv: readonly string[]): {
  command: string;
  flags: Map<string, string | boolean>;
} {
  const [command = "", ...rest] = argv;
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!;
    if (!token.startsWith("--")) {
      throw new Error(`未识别的位置参数：${token}`);
    }
    const eqIdx = token.indexOf("=");
    if (eqIdx > 2) {
      flags.set(token.slice(2, eqIdx), token.slice(eqIdx + 1));
      continue;
    }
    const key = token.slice(2);
    const next = rest[i + 1];
    if (next && !next.startsWith("--")) {
      flags.set(key, next);
      i += 1;
    } else {
      flags.set(key, true);
    }
  }
  return { command, flags };
}

function getStringFlag(flags: Map<string, string | boolean>, name: string): string | undefined {
  const val = flags.get(name);
  return typeof val === "string" ? val : undefined;
}

function getBooleanFlag(flags: Map<string, string | boolean>, name: string): boolean {
  return flags.get(name) === true || flags.get(name) === "true";
}

function getNumberFlag(flags: Map<string, string | boolean>, name: string): number | undefined {
  const raw = getStringFlag(flags, name);
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`参数 --${name} 必须为正整数`);
  }
  return parsed;
}

async function runCli(): Promise<void> {
  const dbUrl = (process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL ?? "").trim();
  if (dbUrl.length === 0) {
    throw new Error("缺少数据库连接串 DATABASE_URL_UNPOOLED 或 DATABASE_URL");
  }

  const { command, flags } = parseCliArgs(process.argv.slice(2));
  const client = postgres(dbUrl, { max: 2, prepare: false });
  const db = drizzle(client, { schema });

  try {
    if (command === "backfill") {
      const keyring = requireProvenanceKeyring();
      const apply = getBooleanFlag(flags, "apply");
      const forceDryRun = getBooleanFlag(flags, "dry-run");
      const dryRun = forceDryRun || !apply;
      const report = await runBackfillProvenance(db, {
        keyring,
        dryRun,
        saveId: getStringFlag(flags, "save-id"),
        userId: getStringFlag(flags, "user-id"),
        issuedBy: getStringFlag(flags, "issued-by"),
        limit: getNumberFlag(flags, "limit"),
        rootDir: getStringFlag(flags, "root-dir"),
      });
      console.log(JSON.stringify(report, null, 2));
      if (report.rejected > 0 && apply) {
        process.exitCode = 2;
      }
      return;
    }

    if (command === "revoke") {
      const userId = getStringFlag(flags, "user-id");
      const saveId = getStringFlag(flags, "save-id");
      const reason = getStringFlag(flags, "reason");
      if (!userId || !saveId || !reason) {
        throw new Error("revoke 必须提供 --user-id <uuid> --save-id <uuid> --reason <text>");
      }
      const res = await runRevokeProvenance(db, { userId, saveId, reason });
      console.log(
        JSON.stringify(
          {
            revoked: res.revoked,
            provenanceId: res.row?.id ?? null,
            revokedAt: res.row?.revokedAt?.toISOString() ?? null,
          },
          null,
          2,
        ),
      );
      return;
    }

    if (command === "rotate") {
      const keyring = requireProvenanceKeyring();
      const oldKeyId = getStringFlag(flags, "old-key-id");
      if (!oldKeyId) {
        throw new Error("rotate 必须提供 --old-key-id <keyId>");
      }
      const apply = getBooleanFlag(flags, "apply");
      const forceDryRun = getBooleanFlag(flags, "dry-run");
      const dryRun = forceDryRun || !apply;
      const report = await runRotateProvenance(db, {
        keyring,
        oldKeyId,
        dryRun,
        batchSize: getNumberFlag(flags, "batch-size"),
        limit: getNumberFlag(flags, "limit"),
        issuedBy: getStringFlag(flags, "issued-by"),
      });
      console.log(JSON.stringify(report, null, 2));
      if (report.failed.length > 0) {
        process.exitCode = 2;
      }
      return;
    }

    throw new Error(
      "用法: npx tsx scripts/v2-provenance-cli.ts <backfill|revoke|rotate> [--apply|--dry-run] [...]",
    );
  } finally {
    await client.end({ timeout: 5 });
  }
}

const isCliEntry =
  typeof process.argv[1] === "string" &&
  pathToFileURL(process.argv[1]).href === import.meta.url;

if (isCliEntry) {
  runCli().catch((err) => {
    console.error("[v2-provenance-cli error]", redactLog(err, ambientSecrets()));
    process.exit(1);
  });
}
