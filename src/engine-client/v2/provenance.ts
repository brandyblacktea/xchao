import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import { and, eq } from "drizzle-orm";

import type { Db } from "@/db";
import { versionBindingProvenance } from "@/db/schema";
import type { Tx } from "@/engine-client/dir";
import type { ProvenanceVerifier, VersionBindingRecord } from "@/lib/versioning/schema";

import { STATE_DELTA_V2_UUID_RE, StateDeltaV2Error, sha256Hex } from "./protocol";

export const PROVENANCE_DOMAIN_PREFIX = "xchao-v2-provenance-v1";
export const PROVENANCE_MIN_SECRET_BYTES = 32;

const KEY_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const SHA256_PREFIXED_RE = /^sha256:[a-f0-9]{64}$/;
const HMAC_PREFIXED_RE = /^hmac-sha256:[a-f0-9]{64}$/;
const ALLOWED_ORIGIN_KINDS = new Set<ProvenanceOriginKind>([
  "system_init",
  "explicit_upgrade",
  "controlled_backfill",
]);

export type ProvenanceOriginKind = "system_init" | "explicit_upgrade" | "controlled_backfill";
export type ProvenanceStatus = "active" | "superseded" | "revoked";
export type VersionBindingProvenanceRow = typeof versionBindingProvenance.$inferSelect;

export interface ProvenanceKeyEntry {
  readonly keyId: string;
  readonly secretBytes: Buffer;
}

export interface ProvenanceKeyring {
  readonly primary: ProvenanceKeyEntry;
  readonly prev: ProvenanceKeyEntry | null;
}

export interface CanonicalProvenanceFields {
  readonly id: string;
  readonly userId: string;
  readonly saveId: string;
  readonly artifactId: string;
  readonly originKind: ProvenanceOriginKind;
  readonly bindingSha256: string;
  readonly bindingSignature: string;
  readonly boundAtSaveVersion: number;
  readonly boundStateDigest: string;
  readonly keyId: string;
}

export class ProvenanceConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProvenanceConfigError";
  }
}

function safeTimingEqualBuffer(a: Buffer, b: Buffer): boolean {
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

function safeTimingEqualUtf8(a: string, b: string): boolean {
  return safeTimingEqualBuffer(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function assertNoNewline(value: string, label: string): void {
  if (value.includes("\n") || value.includes("\r")) {
    throw new StateDeltaV2Error("INVALID_BINDING", `可信来源字段 ${label} 包含非法换行符`);
  }
}

function assertNotReusingOtherServiceSecret(
  secret: string,
  env: Readonly<Record<string, string | undefined>>,
  varName: string,
): void {
  for (const forbiddenName of ["APP_SECRET", "ENGINE_TOKEN", "CRON_SECRET"] as const) {
    const other = env[forbiddenName];
    if (typeof other === "string" && other.length > 0 && safeTimingEqualUtf8(secret, other)) {
      throw new ProvenanceConfigError(
        `${varName} 严禁复用 ${forbiddenName}，必须配置独立高熵来源密钥`,
      );
    }
  }
}

function validateKeyPair(
  rawKeyId: string | undefined,
  rawSecret: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  idVar: string,
  secretVar: string,
): ProvenanceKeyEntry {
  if (typeof rawKeyId !== "string" || typeof rawSecret !== "string") {
    throw new ProvenanceConfigError(`${idVar} 与 ${secretVar} 必须成对配置`);
  }
  if (rawKeyId.length === 0 || rawSecret.length === 0) {
    throw new ProvenanceConfigError(`${idVar} 与 ${secretVar} 不可为空`);
  }
  if (rawKeyId.trim() !== rawKeyId) {
    throw new ProvenanceConfigError(`${idVar} 不可包含首尾空白`);
  }
  if (rawSecret.trim() !== rawSecret) {
    throw new ProvenanceConfigError(`${secretVar} 不可包含首尾空白`);
  }
  if (!KEY_ID_RE.test(rawKeyId)) {
    throw new ProvenanceConfigError(`${idVar} 格式非法，仅允许 1–32 位 [A-Za-z0-9_-]`);
  }
  const secretBytes = Buffer.from(rawSecret, "utf8");
  if (secretBytes.byteLength < PROVENANCE_MIN_SECRET_BYTES) {
    throw new ProvenanceConfigError(
      `${secretVar} 长度不足，至少需要 ${PROVENANCE_MIN_SECRET_BYTES} 字节`,
    );
  }
  assertNotReusingOtherServiceSecret(rawSecret, env, secretVar);
  return {
    keyId: rawKeyId,
    secretBytes,
  };
}

/**
 * 解析持久化可信来源授权 keyring：
 * - 四项环境变量全部未设置或空串时返回 null（用于兼容 V1 无配置态及既有单测）；
 * - 任一项半配、空白、重名、长度不足 32 字节或复用站点/引擎/定时密钥时 fail-closed 抛出异常。
 */
export function parseProvenanceKeyring(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ProvenanceKeyring | null {
  const primaryId = env.V2_PROVENANCE_KEY_ID;
  const primarySecret = env.V2_PROVENANCE_SECRET;
  const prevId = env.V2_PROVENANCE_PREV_KEY_ID;
  const prevSecret = env.V2_PROVENANCE_PREV_SECRET;

  const hasAnyPrimary = (primaryId ?? "").length > 0 || (primarySecret ?? "").length > 0;
  const hasAnyPrev = (prevId ?? "").length > 0 || (prevSecret ?? "").length > 0;

  if (!hasAnyPrimary && !hasAnyPrev) {
    return null;
  }
  if (!hasAnyPrimary) {
    throw new ProvenanceConfigError(
      "已配置备用密钥 V2_PROVENANCE_PREV_* 但缺少主密钥 V2_PROVENANCE_KEY_ID / V2_PROVENANCE_SECRET",
    );
  }

  const primary = validateKeyPair(
    primaryId,
    primarySecret,
    env,
    "V2_PROVENANCE_KEY_ID",
    "V2_PROVENANCE_SECRET",
  );

  let prev: ProvenanceKeyEntry | null = null;
  if (hasAnyPrev) {
    prev = validateKeyPair(
      prevId,
      prevSecret,
      env,
      "V2_PROVENANCE_PREV_KEY_ID",
      "V2_PROVENANCE_PREV_SECRET",
    );
    if (prev.keyId === primary.keyId) {
      throw new ProvenanceConfigError(
        `V2_PROVENANCE_PREV_KEY_ID 与 V2_PROVENANCE_KEY_ID 重名（${primary.keyId}），fail-closed 拒绝`,
      );
    }
  }

  return { primary, prev };
}

/** 强制解析已启用的可信来源 keyring；未配置时 fail-closed 抛错。 */
export function requireProvenanceKeyring(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ProvenanceKeyring {
  const keyring = parseProvenanceKeyring(env);
  if (!keyring) {
    throw new ProvenanceConfigError(
      "缺少主签发密钥配置 V2_PROVENANCE_KEY_ID / V2_PROVENANCE_SECRET",
    );
  }
  return keyring;
}

/** 按 key_id 从当前 keyring 查找核验密钥字节；未知 key_id 一律返回 null。 */
export function findProvenanceKeyBytes(
  keyring: ProvenanceKeyring,
  keyId: string,
): Buffer | null {
  if (keyring.primary.keyId === keyId) {
    return keyring.primary.secretBytes;
  }
  if (keyring.prev && keyring.prev.keyId === keyId) {
    return keyring.prev.secretBytes;
  }
  return null;
}

/** 构造域分离规范化签章载荷（严格 11 行、不可注入字段序）。 */
export function buildCanonicalProvenancePayload(fields: CanonicalProvenanceFields): string {
  if (!STATE_DELTA_V2_UUID_RE.test(fields.id)) {
    throw new StateDeltaV2Error("INVALID_BINDING", "可信来源记录 id 不是合法 UUID");
  }
  if (!STATE_DELTA_V2_UUID_RE.test(fields.userId)) {
    throw new StateDeltaV2Error("INVALID_BINDING", "可信来源记录 user_id 不是合法 UUID");
  }
  if (!STATE_DELTA_V2_UUID_RE.test(fields.saveId)) {
    throw new StateDeltaV2Error("INVALID_BINDING", "可信来源记录 save_id 不是合法 UUID");
  }
  if (fields.artifactId.trim().length === 0) {
    throw new StateDeltaV2Error("INVALID_BINDING", "可信来源记录 artifact_id 为空");
  }
  assertNoNewline(fields.artifactId, "artifactId");
  if (!ALLOWED_ORIGIN_KINDS.has(fields.originKind)) {
    throw new StateDeltaV2Error("INVALID_BINDING", "可信来源记录 origin_kind 非法");
  }
  if (!SHA256_HEX_RE.test(fields.bindingSha256)) {
    throw new StateDeltaV2Error("INVALID_BINDING", "可信来源记录 binding_sha256 格式非法");
  }
  if (!SHA256_PREFIXED_RE.test(fields.bindingSignature)) {
    throw new StateDeltaV2Error("INVALID_BINDING", "可信来源记录 binding_signature 格式非法");
  }
  if (!Number.isInteger(fields.boundAtSaveVersion) || fields.boundAtSaveVersion < 0) {
    throw new StateDeltaV2Error("INVALID_BINDING", "可信来源记录 bound_at_save_version 非法");
  }
  if (!SHA256_PREFIXED_RE.test(fields.boundStateDigest)) {
    throw new StateDeltaV2Error("INVALID_BINDING", "可信来源记录 bound_state_digest 格式非法");
  }
  if (!KEY_ID_RE.test(fields.keyId)) {
    throw new StateDeltaV2Error("INVALID_BINDING", "可信来源记录 key_id 格式非法");
  }

  return [
    PROVENANCE_DOMAIN_PREFIX,
    fields.id,
    fields.userId,
    fields.saveId,
    fields.artifactId,
    fields.originKind,
    fields.bindingSha256,
    fields.bindingSignature,
    String(fields.boundAtSaveVersion),
    fields.boundStateDigest,
    fields.keyId,
  ].join("\n");
}

/** 计算 `hmac-sha256:<64hex>` 签章。 */
export function computeProvenanceAttestationMac(
  fields: CanonicalProvenanceFields,
  secretBytes: Buffer,
): string {
  const canonical = buildCanonicalProvenancePayload(fields);
  const macHex = createHmac("sha256", secretBytes).update(canonical, "utf8").digest("hex");
  return `hmac-sha256:${macHex}`;
}

export interface VerifyProvenanceRecordSyncInput {
  readonly keyring: ProvenanceKeyring | null | undefined;
  readonly grantRow: VersionBindingProvenanceRow | null | undefined;
  readonly binding: VersionBindingRecord;
  readonly bindingBytes: Buffer | Uint8Array;
  readonly ctx: {
    readonly saveId: string;
    readonly userId: string;
  };
}

/**
 * 纯同步可信来源 7 项联合校验（禁止任何 I/O 或异步等待，必须严格返回布尔 true 才算通过）：
 * 1. 行存在且 status = 'active'、revokedAt === null、supersededAt === null；
 * 2. userId 与 saveId 同上下文及 binding 记录严格一致；
 * 3. artifactId 同 binding 一致；
 * 4. boundAtSaveVersion 与 boundStateDigest 同 binding 一致；
 * 5. bindingSha256 与 system/version_binding.json 原始字节 SHA-256 恒时一致；
 * 6. bindingSignature 与 binding.signature 恒时一致；
 * 7. keyId 命中当前 keyring（含轮换窗口 PREV）且重算 attestation_mac 恒时一致。
 */
export function verifyProvenanceRecordSync(input: VerifyProvenanceRecordSyncInput): boolean {
  const { keyring, grantRow, binding, bindingBytes, ctx } = input;
  if (!keyring || !grantRow) return false;

  // 1. 状态与时间戳一致性
  if (
    grantRow.status !== "active" ||
    grantRow.revokedAt !== null ||
    grantRow.supersededAt !== null
  ) {
    return false;
  }

  // 2. 归属与档标识一致
  if (
    grantRow.userId !== ctx.userId ||
    grantRow.saveId !== ctx.saveId ||
    binding.userId !== ctx.userId ||
    binding.saveId !== ctx.saveId
  ) {
    return false;
  }

  // 3. 制品标识一致
  if (grantRow.artifactId !== binding.artifactId) {
    return false;
  }

  // 4. 绑定版本与状态摘要一致
  if (
    grantRow.boundAtSaveVersion !== binding.boundAtSaveVersion ||
    grantRow.boundStateDigest !== binding.boundStateDigest
  ) {
    return false;
  }

  // 5. 原始绑定字节 SHA-256 恒时一致
  const actualBindingSha256 = sha256Hex(bindingBytes);
  if (
    !SHA256_HEX_RE.test(grantRow.bindingSha256) ||
    !safeTimingEqualUtf8(grantRow.bindingSha256, actualBindingSha256)
  ) {
    return false;
  }

  // 6. V1 绑定签名恒时一致
  if (
    typeof binding.signature !== "string" ||
    !SHA256_PREFIXED_RE.test(grantRow.bindingSignature) ||
    !safeTimingEqualUtf8(grantRow.bindingSignature, binding.signature)
  ) {
    return false;
  }

  // 7. 服务端 keyring 定位密钥并重算 HMAC-SHA256 恒时比对
  if (!HMAC_PREFIXED_RE.test(grantRow.attestationMac)) {
    return false;
  }
  if (!ALLOWED_ORIGIN_KINDS.has(grantRow.originKind as ProvenanceOriginKind)) {
    return false;
  }
  const keyBytes = findProvenanceKeyBytes(keyring, grantRow.keyId);
  if (!keyBytes) {
    return false;
  }

  let expectedMac: string;
  try {
    expectedMac = computeProvenanceAttestationMac(
      {
        id: grantRow.id,
        userId: grantRow.userId,
        saveId: grantRow.saveId,
        artifactId: grantRow.artifactId,
        originKind: grantRow.originKind as ProvenanceOriginKind,
        bindingSha256: grantRow.bindingSha256,
        bindingSignature: grantRow.bindingSignature,
        boundAtSaveVersion: grantRow.boundAtSaveVersion,
        boundStateDigest: grantRow.boundStateDigest,
        keyId: grantRow.keyId,
      },
      keyBytes,
    );
  } catch {
    return false;
  }

  return safeTimingEqualUtf8(grantRow.attestationMac, expectedMac);
}

/** 将同事务查出的授权行与原始绑定字节封装为同步 ProvenanceVerifier 供 verifyReadOnlyStatusBinding 调用。 */
export function createPersistedProvenanceVerifier(
  keyring: ProvenanceKeyring | null | undefined,
  grantRow: VersionBindingProvenanceRow | null | undefined,
  bindingBytes: Buffer | Uint8Array,
): ProvenanceVerifier {
  return (binding, ctx): boolean =>
    verifyProvenanceRecordSync({
      keyring,
      grantRow,
      binding,
      bindingBytes,
      ctx: {
        saveId: ctx.saveId ?? "",
        userId: ctx.userId ?? "",
      },
    });
}

/** 在当前短事务内持 FOR SHARE 读取用户存档唯一活跃授权行（严禁另开连接）。 */
export async function readActiveVersionBindingProvenanceForShare(
  dbOrTx: Db | Tx,
  input: { userId: string; saveId: string },
): Promise<VersionBindingProvenanceRow | null> {
  const [row] = await dbOrTx
    .select()
    .from(versionBindingProvenance)
    .where(
      and(
        eq(versionBindingProvenance.userId, input.userId),
        eq(versionBindingProvenance.saveId, input.saveId),
        eq(versionBindingProvenance.status, "active"),
      ),
    )
    .for("share");
  return row ?? null;
}

export interface IssueProvenanceInput {
  readonly keyring: ProvenanceKeyring;
  readonly userId: string;
  readonly saveId: string;
  readonly originKind: ProvenanceOriginKind;
  readonly issuedBy: string;
  readonly binding: VersionBindingRecord;
  readonly bindingBytes: Buffer;
  readonly supersedesId?: string | null;
  readonly now?: Date;
}

/** 在既有事务中用当前主密钥签发一条 active 持久来源授权记录。 */
export async function issueVersionBindingProvenanceInTx(
  tx: Tx,
  input: IssueProvenanceInput,
): Promise<VersionBindingProvenanceRow> {
  const issuedBy = input.issuedBy.trim();
  if (issuedBy.length === 0 || Buffer.byteLength(issuedBy, "utf8") > 64) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "issuedBy 必须为 1–64 字节非空字符串");
  }
  const bindingSignature = input.binding.signature;
  if (typeof bindingSignature !== "string" || !SHA256_PREFIXED_RE.test(bindingSignature)) {
    throw new StateDeltaV2Error("INVALID_BINDING", "待签发版本绑定缺少有效 V1 signature");
  }
  if (input.binding.userId !== input.userId || input.binding.saveId !== input.saveId) {
    throw new StateDeltaV2Error("INVALID_BINDING", "待签发版本绑定归属与目标存档不符");
  }

  const id = randomUUID();
  const bindingSha256 = sha256Hex(input.bindingBytes);
  const keyId = input.keyring.primary.keyId;
  const attestationMac = computeProvenanceAttestationMac(
    {
      id,
      userId: input.userId,
      saveId: input.saveId,
      artifactId: input.binding.artifactId,
      originKind: input.originKind,
      bindingSha256,
      bindingSignature,
      boundAtSaveVersion: input.binding.boundAtSaveVersion,
      boundStateDigest: input.binding.boundStateDigest,
      keyId,
    },
    input.keyring.primary.secretBytes,
  );
  const issuedAt = input.now ?? new Date();

  const [inserted] = await tx
    .insert(versionBindingProvenance)
    .values({
      id,
      userId: input.userId,
      saveId: input.saveId,
      artifactId: input.binding.artifactId,
      originKind: input.originKind,
      bindingSha256,
      bindingSignature,
      boundAtSaveVersion: input.binding.boundAtSaveVersion,
      boundStateDigest: input.binding.boundStateDigest,
      keyId,
      attestationMac,
      status: "active",
      issuedBy,
      issuedAt,
      supersedesId: input.supersedesId ?? null,
    })
    .returning();
  if (!inserted) {
    throw new Error("写入 version_binding_provenance 授权记录失败");
  }
  return inserted;
}

/** 原子换签：先将原 active 行置为 superseded（释放部分唯一索引），再插入新 active 行并单向回指 supersedes_id。 */
export async function supersedeAndIssueVersionBindingProvenanceInTx(
  tx: Tx,
  input: Omit<IssueProvenanceInput, "supersedesId"> & { readonly existingActiveId: string },
): Promise<{ superseded: VersionBindingProvenanceRow; active: VersionBindingProvenanceRow }> {
  const now = input.now ?? new Date();
  const [superseded] = await tx
    .update(versionBindingProvenance)
    .set({
      status: "superseded",
      supersededAt: now,
    })
    .where(
      and(
        eq(versionBindingProvenance.id, input.existingActiveId),
        eq(versionBindingProvenance.userId, input.userId),
        eq(versionBindingProvenance.saveId, input.saveId),
        eq(versionBindingProvenance.status, "active"),
      ),
    )
    .returning();
  if (!superseded) {
    throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "换签前原 active 授权行状态已变化");
  }

  const active = await issueVersionBindingProvenanceInTx(tx, {
    ...input,
    supersedesId: superseded.id,
    now,
  });
  return { superseded, active };
}

/** 即时撤销指定存档当前 active 授权（仅写授权账本，不触碰业务五表或 save_file）。 */
export async function revokeActiveVersionBindingProvenanceInTx(
  tx: Tx,
  input: {
    readonly userId: string;
    readonly saveId: string;
    readonly reason: string;
    readonly now?: Date;
  },
): Promise<VersionBindingProvenanceRow | null> {
  const reason = input.reason.trim();
  if (reason.length === 0 || Buffer.byteLength(reason, "utf8") > 512) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "revoked_reason 必须为 1–512 字节非空字符串");
  }
  const now = input.now ?? new Date();
  const [revoked] = await tx
    .update(versionBindingProvenance)
    .set({
      status: "revoked",
      revokedAt: now,
      revokedReason: reason,
    })
    .where(
      and(
        eq(versionBindingProvenance.userId, input.userId),
        eq(versionBindingProvenance.saveId, input.saveId),
        eq(versionBindingProvenance.status, "active"),
      ),
    )
    .returning();
  return revoked ?? null;
}

/** 主备双密钥轮换：在同一短事务中锁住当前 active 行、核验旧 MAC 后用当前主密钥原子换签。 */
export async function rotateActiveProvenanceKeyInTx(
  tx: Tx,
  input: {
    readonly keyring: ProvenanceKeyring;
    readonly rowId: string;
    readonly issuedBy?: string;
    readonly now?: Date;
  },
): Promise<{ superseded: VersionBindingProvenanceRow; active: VersionBindingProvenanceRow }> {
  const [existing] = await tx
    .select()
    .from(versionBindingProvenance)
    .where(
      and(
        eq(versionBindingProvenance.id, input.rowId),
        eq(versionBindingProvenance.status, "active"),
      ),
    )
    .for("update");
  if (!existing) {
    throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", `待轮换授权行不存在或已非 active：${input.rowId}`);
  }

  const oldKeyBytes = findProvenanceKeyBytes(input.keyring, existing.keyId);
  if (!oldKeyBytes) {
    throw new StateDeltaV2Error(
      "INVALID_BINDING",
      `当前 keyring 未包含待轮换记录的 key_id=${existing.keyId}（请先将其置于 V2_PROVENANCE_PREV_*）`,
    );
  }
  const expectedOldMac = computeProvenanceAttestationMac(
    {
      id: existing.id,
      userId: existing.userId,
      saveId: existing.saveId,
      artifactId: existing.artifactId,
      originKind: existing.originKind as ProvenanceOriginKind,
      bindingSha256: existing.bindingSha256,
      bindingSignature: existing.bindingSignature,
      boundAtSaveVersion: existing.boundAtSaveVersion,
      boundStateDigest: existing.boundStateDigest,
      keyId: existing.keyId,
    },
    oldKeyBytes,
  );
  if (!safeTimingEqualUtf8(existing.attestationMac, expectedOldMac)) {
    throw new StateDeltaV2Error("INVALID_BINDING", `待轮换记录 ${existing.id} 既有 MAC 校验失败，拒绝重签`);
  }

  const now = input.now ?? new Date();
  const [superseded] = await tx
    .update(versionBindingProvenance)
    .set({
      status: "superseded",
      supersededAt: now,
    })
    .where(
      and(
        eq(versionBindingProvenance.id, existing.id),
        eq(versionBindingProvenance.status, "active"),
      ),
    )
    .returning();
  if (!superseded) {
    throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", `更新旧授权行 ${existing.id} 为 superseded 失败`);
  }

  const issuedBy = (input.issuedBy ?? "operator_rotate").trim();
  if (issuedBy.length === 0 || Buffer.byteLength(issuedBy, "utf8") > 64) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "issuedBy 必须为 1–64 字节非空字符串");
  }

  const newId = randomUUID();
  const newKeyId = input.keyring.primary.keyId;
  const newMac = computeProvenanceAttestationMac(
    {
      id: newId,
      userId: existing.userId,
      saveId: existing.saveId,
      artifactId: existing.artifactId,
      originKind: existing.originKind as ProvenanceOriginKind,
      bindingSha256: existing.bindingSha256,
      bindingSignature: existing.bindingSignature,
      boundAtSaveVersion: existing.boundAtSaveVersion,
      boundStateDigest: existing.boundStateDigest,
      keyId: newKeyId,
    },
    input.keyring.primary.secretBytes,
  );

  const [active] = await tx
    .insert(versionBindingProvenance)
    .values({
      id: newId,
      userId: existing.userId,
      saveId: existing.saveId,
      artifactId: existing.artifactId,
      originKind: existing.originKind,
      bindingSha256: existing.bindingSha256,
      bindingSignature: existing.bindingSignature,
      boundAtSaveVersion: existing.boundAtSaveVersion,
      boundStateDigest: existing.boundStateDigest,
      keyId: newKeyId,
      attestationMac: newMac,
      status: "active",
      issuedBy,
      issuedAt: now,
      supersedesId: existing.id,
    })
    .returning();
  if (!active) {
    throw new Error("写入轮换后 active 授权行失败");
  }
  return { superseded, active };
}
