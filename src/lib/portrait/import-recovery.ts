/**
 * 存档分片导入的**客户端恢复记录**与判定（审阅 R17-6）。
 *
 * ## 缺陷是什么
 *
 * 旧界面的 `importFile` 每次选文件都 `begin` 一个新批次，`importId` 只是函数内的
 * 局部变量。于是：服务端 `commit` 已经成功、浏览器只是丢了响应时，页面报
 * `Failed to fetch`；用户重新选同一个文件，界面又 `begin` 一个批次、又 `commit`
 * 一次，最终出现**两份存档**。服务端的重放/幂等/缺片拒绝全都对，坏的是客户端
 * 没有把「上一次没确认完的导入」带到下一次尝试里。
 *
 * ## 恢复协议
 *
 * 1. `begin` 成功后、上传任何分片之前，把「当前用户 + 文件指纹 + importId + 本地
 *    阶段」写进 localStorage；键按用户隔离（`xchao.import-recovery.v1:<userId>`）；
 * 2. 失败或刷新后**先查** `GET /api/saves/import?importId=…`：
 *    - `committed` → 取原回执（同一 `saveId`），不重新建档；
 *    - `ready` → 重试**同一个** `commit`；
 *    - `open` → 用户重新选择同一文件后，按 `status.received.length` 续传缺片
 *      （服务端严格按序，所以已收片一定是 0..n-1 的前缀）；
 * 3. 只有确认完成、明确取消或用户明确「另导入一份」时才清理记录；失败时记录与
 *    原始报错都保留，刷新后仍能恢复；
 * 4. 换用户不跨用户恢复：读取时校验 `record.userId`，判定层再校验一次。
 *
 * ## 为什么指纹判等不看 lastModified
 *
 * 判等用 `name + size + sha256`，`lastModified` 只记录不比较。原因很具体：
 * 浏览器重新选择文件、复制文件或测试工具注入同内容文件时，`lastModified` 会变，
 * 但内容相同，续传是**安全的**；拿它判等只会把本可恢复的导入误判成「换了文件」。
 * 内容（sha256）不同则一定不能续传——拼错字节的归档仍然「能解析」，那种错误
 * 比直接报错难查得多。name 参与判等是偏保守的选择：同名同内容才静默续传。
 *
 * 本文件是**纯逻辑**（不碰 window/fetch/DOM），供 `tests/import-recovery.test.ts`
 * 在 node 里回归；页面只负责把它接到 localStorage 与真实 HTTP 上。
 */

/** localStorage 键前缀；后面接 userId，实现按用户隔离。 */
export const RECOVERY_KEY_PREFIX = "xchao.import-recovery.v1:";

/** 记录格式版本；格式不兼容时旧记录直接忽略（不做迁移）。 */
export const RECOVERY_VERSION = 1;

/** 文件指纹。sha256 覆盖内容；name/size/lastModified 用于识别「是不是同一个文件」。 */
export interface FileFingerprint {
  name: string;
  size: number;
  /** 浏览器 `File.lastModified`。只记录、不参与判等（见文件头说明）。 */
  lastModified: number;
  /** 文件内容 sha256，小写十六进制。 */
  sha256: string;
}

/** 本地记录的阶段，仅用于界面提示；服务端 status 才是权威。 */
export type RecoveryPhase = "uploading" | "committing" | "failed";

export interface ImportRecoveryRecord {
  version: typeof RECOVERY_VERSION;
  userId: string;
  importId: string;
  fingerprint: FileFingerprint;
  totalChunks: number;
  /** begin 时声明的整包 sha256，用于和服务端回执对账。 */
  archiveSha256: string;
  phase: RecoveryPhase;
  /** 最近一次失败原文。**不翻译**：网络错误就保留 "Failed to fetch"。 */
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

/** localStorage 的最小接口（测试里用内存实现）。 */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const SHA256_RE = /^[0-9a-f]{64}$/;

/** 把任意浏览器文件元信息收敛成指纹（sha256 统一小写）。 */
export function makeFileFingerprint(input: {
  name: string;
  size: number;
  lastModified: number;
  sha256: string;
}): FileFingerprint {
  return {
    name: input.name,
    size: input.size,
    lastModified: input.lastModified,
    sha256: input.sha256.toLowerCase(),
  };
}

/**
 * 两个指纹是否是「可安全续传的同一个文件」。
 *
 * 比较 name + size + sha256；**不比较 lastModified**（见文件头）。sha256 为空或
 * 长度不对时一律判不等，避免把损坏记录当成可恢复。
 */
export function fingerprintMatches(a: FileFingerprint | null, b: FileFingerprint | null): boolean {
  if (!a || !b) return false;
  if (!SHA256_RE.test(a.sha256) || !SHA256_RE.test(b.sha256)) return false;
  return a.name === b.name && a.size === b.size && a.sha256 === b.sha256;
}

/** 一个用户的恢复记录键。 */
export function recoveryStorageKey(userId: string): string {
  return `${RECOVERY_KEY_PREFIX}${userId}`;
}

function isRecord(value: unknown): value is ImportRecoveryRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  if (r.version !== RECOVERY_VERSION) return false;
  if (typeof r.userId !== "string" || r.userId === "") return false;
  if (typeof r.importId !== "string" || r.importId === "") return false;
  if (typeof r.totalChunks !== "number" || !Number.isInteger(r.totalChunks) || r.totalChunks < 1) return false;
  if (r.phase !== "uploading" && r.phase !== "committing" && r.phase !== "failed") return false;
  if (r.lastError !== null && typeof r.lastError !== "string") return false;
  if (typeof r.createdAt !== "number" || typeof r.updatedAt !== "number") return false;
  if (typeof r.archiveSha256 !== "string" || !SHA256_RE.test(r.archiveSha256.toLowerCase())) return false;
  const f = r.fingerprint;
  if (!f || typeof f !== "object") return false;
  const fp = f as Record<string, unknown>;
  if (typeof fp.name !== "string" || fp.name === "") return false;
  if (typeof fp.size !== "number" || !Number.isInteger(fp.size) || fp.size < 0) return false;
  if (typeof fp.lastModified !== "number") return false;
  if (typeof fp.sha256 !== "string" || !SHA256_RE.test(fp.sha256.toLowerCase())) return false;
  return true;
}

/**
 * 读当前用户的恢复记录。
 *
 * 只有键下记录的 `userId` 与当前用户一致才返回；不一致（例如同浏览器换过账号、
 * 或键被手工改过）返回 null 并清掉，绝不让别人未完成的导入被当成本用户的。
 * 记录损坏 / 旧版本同样清掉并返回 null——**恢复失败不能把页面卡死**。
 */
export function readRecovery(storage: StorageLike | null, userId: string): ImportRecoveryRecord | null {
  if (!storage) return null;
  let raw: string | null = null;
  try {
    raw = storage.getItem(recoveryStorageKey(userId));
  } catch {
    return null;
  }
  if (!raw) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    safeRemove(storage, userId);
    return null;
  }
  if (!isRecord(parsed) || parsed.userId !== userId) {
    safeRemove(storage, userId);
    return null;
  }
  return {
    ...parsed,
    fingerprint: { ...parsed.fingerprint, sha256: parsed.fingerprint.sha256.toLowerCase() },
    archiveSha256: parsed.archiveSha256.toLowerCase(),
  };
}

/** 写记录；存储不可用（隐私模式/配额满）时返回 false，导入本身不因此失败。 */
export function writeRecovery(storage: StorageLike | null, record: ImportRecoveryRecord): boolean {
  if (!storage) return false;
  try {
    storage.setItem(recoveryStorageKey(record.userId), JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

/** 清掉当前用户的恢复记录。 */
export function clearRecovery(storage: StorageLike | null, userId: string): void {
  if (!storage) return;
  safeRemove(storage, userId);
}

function safeRemove(storage: StorageLike, userId: string): void {
  try {
    storage.removeItem(recoveryStorageKey(userId));
  } catch {
    // 存储不可用时忽略：没有记录就没有可恢复的东西。
  }
}

/** 构造一条新记录（begin 成功后写入）。 */
export function newRecoveryRecord(input: {
  userId: string;
  importId: string;
  fingerprint: FileFingerprint;
  totalChunks: number;
  archiveSha256: string;
  now: number;
  phase?: RecoveryPhase;
  lastError?: string | null;
}): ImportRecoveryRecord {
  return {
    version: RECOVERY_VERSION,
    userId: input.userId,
    importId: input.importId,
    fingerprint: { ...input.fingerprint, sha256: input.fingerprint.sha256.toLowerCase() },
    totalChunks: input.totalChunks,
    archiveSha256: input.archiveSha256.toLowerCase(),
    phase: input.phase ?? "uploading",
    lastError: input.lastError ?? null,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

/** 返回一份带新阶段/错误/时间戳的记录副本，原对象不修改。 */
export function advanceRecovery(
  record: ImportRecoveryRecord,
  patch: { phase?: RecoveryPhase; lastError?: string | null; now: number },
): ImportRecoveryRecord {
  return {
    ...record,
    ...(patch.phase ? { phase: patch.phase } : {}),
    ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
    updatedAt: patch.now,
  };
}

/** 服务端 `GET /api/saves/import?importId=` 的状态（`src/lib/portrait/chunks.ts` 的 ImportStatus）。 */
export type ServerImportStatus = "open" | "ready" | "committed" | "cancelled" | "expired";

export interface ImportStatusSnapshot {
  status: ServerImportStatus;
  received: number[];
  totalChunks: number;
  /** 已提交批次的持久回执；`committed` 时应有。 */
  committed?: { id: string } | null;
}

/**
 * 一次状态查询的结果。
 *
 * `error` 保留**原始错误文本**（如 `Failed to fetch`），不翻译成笼统中文；
 * `httpStatus` 用于区分「批次没了（404/410）」和「网络抖了（null）」。
 */
export interface StatusFetch {
  snapshot: ImportStatusSnapshot | null;
  error: string | null;
  httpStatus: number | null;
}

/**
 * 恢复判定。
 *
 * | 输入 | 动作 |
 * |---|---|
 * | 无记录 / 记录属于别的用户 | `ignore` |
 * | 有记录但还没查状态 | `check` |
 * | 查询网络失败 | `status-unknown`（保留原文，**不清记录**） |
 * | 404/410/已取消/已过期/记录损坏 | `missing`（清理记录） |
 * | committed | `use-receipt`（同一 saveId，不重新建档） |
 * | committed 且用户重选的是另一个文件 | `committed-new-file`（先确认旧回执） |
 * | ready | `retry-commit` / 指纹不符则 `mismatch` |
 * | open 且没有重选文件 | `need-file`（提示重新选择同一文件） |
 * | open 且指纹相符 | `resume`（从 `received.length` 续传） |
 * | open 且指纹不符 | `mismatch`（不悄悄续传） |
 */
export type RecoveryDecision =
  | { action: "ignore"; reason: "no-record" | "foreign-user" }
  | { action: "check" }
  | { action: "status-unknown"; error: string }
  | { action: "missing"; message: string }
  | { action: "use-receipt"; saveId: string }
  | { action: "committed-new-file"; saveId: string; message: string }
  | { action: "retry-commit" }
  | { action: "resume"; nextIndex: number; totalChunks: number }
  | { action: "need-file"; received: number; totalChunks: number }
  | { action: "mismatch"; reason: "selected-differs"; stage: "open" | "ready" };

/** 已收分片是否是 `0..n-1` 的连续前缀（服务端按序追加，续传起点即 n）。 */
export function isContiguousPrefix(received: number[], totalChunks: number): boolean {
  if (!Array.isArray(received)) return false;
  if (received.length > totalChunks) return false;
  return received.every((value, index) => Number.isInteger(value) && value === index);
}

export function decideRecovery(input: {
  currentUserId: string;
  record: ImportRecoveryRecord | null;
  status: StatusFetch;
  /** 用户刚重新选择的文件指纹；页面加载时为 null。 */
  selection: FileFingerprint | null;
}): RecoveryDecision {
  const { currentUserId, record, status, selection } = input;

  if (!record) return { action: "ignore", reason: "no-record" };
  // 双层用户隔离：读取已按 userId 取键，这里再防一次「记录被塞进本用户键」。
  if (record.userId !== currentUserId) return { action: "ignore", reason: "foreign-user" };

  // 还没查状态（例如本地刚失败、尚未重查）。
  if (!status.snapshot && !status.error) return { action: "check" };

  if (!status.snapshot) {
    if (status.httpStatus === 404 || status.httpStatus === 410) {
      return { action: "missing", message: "上次导入的批次已过期或已取消（服务端找不到），恢复记录已清理。" };
    }
    return { action: "status-unknown", error: status.error ?? "查询上次导入的状态失败" };
  }

  const snapshot = status.snapshot;

  // 记录与批次对不上：不拿错批次的回执冒充本次导入。
  if (snapshot.totalChunks !== record.totalChunks) {
    return { action: "missing", message: "恢复记录与批次的分片数不一致，恢复记录已清理。" };
  }

  if (snapshot.status === "committed") {
    const saveId = snapshot.committed?.id;
    if (!saveId) {
      return { action: "missing", message: "批次显示已提交但缺少回执，恢复记录已清理。" };
    }
    if (selection && !fingerprintMatches(selection, record.fingerprint)) {
      return {
        action: "committed-new-file",
        saveId,
        message: `上次导入其实已经完成（存档 ${saveId.slice(0, 8)}），所选文件与它不同。`,
      };
    }
    return { action: "use-receipt", saveId };
  }

  if (snapshot.status === "cancelled" || snapshot.status === "expired") {
    return { action: "missing", message: "上次导入已取消或过期，恢复记录已清理。" };
  }

  const differs = selection !== null && !fingerprintMatches(selection, record.fingerprint);

  if (snapshot.status === "ready") {
    if (differs) return { action: "mismatch", reason: "selected-differs", stage: "ready" };
    return { action: "retry-commit" };
  }

  // open：已收片必须是连续前缀；否则说明服务端数据异常，别拿它拼归档。
  if (!isContiguousPrefix(snapshot.received, snapshot.totalChunks)) {
    return { action: "missing", message: "服务端已收分片不连续，恢复记录已清理。" };
  }
  if (snapshot.received.length >= snapshot.totalChunks) {
    // 理论上是 ready；兼容旧数据：片已齐就直接重试 commit。
    if (differs) return { action: "mismatch", reason: "selected-differs", stage: "ready" };
    return { action: "retry-commit" };
  }
  if (!selection) {
    return { action: "need-file", received: snapshot.received.length, totalChunks: snapshot.totalChunks };
  }
  if (differs) {
    return { action: "mismatch", reason: "selected-differs", stage: "open" };
  }
  return { action: "resume", nextIndex: snapshot.received.length, totalChunks: snapshot.totalChunks };
}
