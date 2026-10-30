import { describe, expect, it } from "vitest";

import {
  advanceRecovery,
  clearRecovery,
  decideRecovery,
  fingerprintMatches,
  isContiguousPrefix,
  makeFileFingerprint,
  newRecoveryRecord,
  readRecovery,
  recoveryStorageKey,
  writeRecovery,
  type FileFingerprint,
  type ImportRecoveryRecord,
  type StatusFetch,
  type StorageLike,
} from "@/lib/portrait/import-recovery";

/**
 * R17-6：导入成功但浏览器丢了响应后，重选同一文件必须回到**原批次**，不能另建一档。
 *
 * 服务端的重放/幂等/缺片拒绝已经有独立诊断；这条单测守的是客户端恢复路径的
 * **判据本身**——指纹怎么算、记录按用户怎么存、给定 status 与重选文件该做什么。
 * 页面级验证（浏览器丢响应后最终只有 1 档、同 saveId）在
 * `tools/golden/release-pr17-r6-ui.repro.cjs` 与实际运行里，不在这里重复。
 */

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER_USER = "22222222-2222-4222-8222-222222222222";
const SHA = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);

function fp(overrides: Partial<FileFingerprint> = {}): FileFingerprint {
  return makeFileFingerprint({
    name: "嘉靖朝.json",
    size: 4096,
    lastModified: 1_700_000_000_000,
    sha256: SHA,
    ...overrides,
  });
}

function record(overrides: Partial<ImportRecoveryRecord> = {}): ImportRecoveryRecord {
  return {
    ...newRecoveryRecord({
      userId: USER,
      importId: "import-1",
      fingerprint: fp(),
      totalChunks: 3,
      archiveSha256: SHA,
      now: 1_700_000_000_000,
    }),
    ...overrides,
  };
}

function statusFetch(overrides: Partial<StatusFetch> = {}): StatusFetch {
  return { snapshot: null, error: null, httpStatus: null, ...overrides };
}

/** 内存版 localStorage；可模拟写入失败。 */
function memoryStorage(options: { failWrites?: boolean } = {}): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      if (options.failWrites) throw new Error("QuotaExceededError");
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

describe("文件指纹：内容相同才能续传", () => {
  it("同一文件的指纹判等（lastModified 变了也算同一个文件）", () => {
    // 浏览器重新选择文件或复制文件会改 lastModified，但字节没变，续传是安全的。
    const first = fp({ lastModified: 1 });
    const again = fp({ lastModified: 999_999 });
    expect(fingerprintMatches(first, again)).toBe(true);
  });

  it("内容 hash 不同判不等（换文件不能悄悄续传）", () => {
    expect(fingerprintMatches(fp(), fp({ sha256: SHA_B }))).toBe(false);
  });

  it("同名同内容但大小不同判不等（记录本身就不一致）", () => {
    expect(fingerprintMatches(fp(), fp({ size: 4097 }))).toBe(false);
  });

  it("改了文件名判不等（偏保守：只有同名同内容才静默续传）", () => {
    expect(fingerprintMatches(fp(), fp({ name: "另一份.json" }))).toBe(false);
  });

  it("sha256 不是 64 位十六进制时一律判不等", () => {
    expect(fingerprintMatches(fp(), fp({ sha256: "" }))).toBe(false);
    expect(fingerprintMatches(fp(), fp({ sha256: "xyz" }))).toBe(false);
    expect(fingerprintMatches(null, fp())).toBe(false);
  });

  it("构造指纹时 sha256 统一成小写", () => {
    expect(makeFileFingerprint({ name: "x.json", size: 1, lastModified: 0, sha256: SHA_B.toUpperCase() }).sha256).toBe(SHA_B);
  });
});

describe("恢复记录的读写：按用户隔离", () => {
  it("写入后能读回同一个 importId 与指纹", () => {
    const storage = memoryStorage();
    const item = record();
    expect(writeRecovery(storage, item)).toBe(true);
    const loaded = readRecovery(storage, USER);
    expect(loaded?.importId).toBe("import-1");
    expect(loaded?.fingerprint.sha256).toBe(SHA);
    expect(loaded?.phase).toBe("uploading");
  });

  it("键里带用户 id，别的用户的记录读不到（不跨用户恢复）", () => {
    const storage = memoryStorage();
    writeRecovery(storage, record({ userId: OTHER_USER }));
    expect(storage.data.has(recoveryStorageKey(OTHER_USER))).toBe(true);
    expect(readRecovery(storage, USER)).toBeNull();
  });

  it("记录被塞进本用户键但 userId 不符时忽略并清理", () => {
    const storage = memoryStorage();
    storage.setItem(recoveryStorageKey(USER), JSON.stringify(record({ userId: OTHER_USER })));
    expect(readRecovery(storage, USER)).toBeNull();
    expect(storage.data.has(recoveryStorageKey(USER))).toBe(false);
  });

  it("记录损坏（非法 JSON）时返回 null 并清理，不把页面卡死", () => {
    const storage = memoryStorage();
    storage.setItem(recoveryStorageKey(USER), "{not json");
    expect(readRecovery(storage, USER)).toBeNull();
    expect(storage.data.has(recoveryStorageKey(USER))).toBe(false);
  });

  it("旧版本或字段缺失的记录忽略并清理", () => {
    const storage = memoryStorage();
    storage.setItem(recoveryStorageKey(USER), JSON.stringify({ version: 0, userId: USER }));
    expect(readRecovery(storage, USER)).toBeNull();
    expect(storage.data.has(recoveryStorageKey(USER))).toBe(false);
  });

  it("存储不可用/写入失败时不抛错（导入本身不能因此失败）", () => {
    const failing = memoryStorage({ failWrites: true });
    expect(writeRecovery(failing, record())).toBe(false);
    expect(readRecovery(null, USER)).toBeNull();
    expect(() => clearRecovery(null, USER)).not.toThrow();
  });

  it("clear 只清当前用户自己的键", () => {
    const storage = memoryStorage();
    writeRecovery(storage, record());
    writeRecovery(storage, record({ userId: OTHER_USER }));
    clearRecovery(storage, USER);
    expect(readRecovery(storage, USER)).toBeNull();
    expect(readRecovery(storage, OTHER_USER)).not.toBeNull();
  });

  it("advanceRecovery 只改阶段/错误/时间，不修改原记录", () => {
    const before = record();
    const after = advanceRecovery(before, { phase: "failed", lastError: "Failed to fetch", now: 99 });
    expect(after.phase).toBe("failed");
    expect(after.lastError).toBe("Failed to fetch");
    expect(after.updatedAt).toBe(99);
    expect(before.phase).toBe("uploading");
  });
});

describe("恢复判定：给定服务端 status 与重选文件", () => {
  it("没有记录：按新导入处理", () => {
    const decision = decideRecovery({ currentUserId: USER, record: null, status: statusFetch(), selection: null });
    expect(decision.action).toBe("ignore");
  });

  it("记录属于别的用户：不跨用户恢复", () => {
    const decision = decideRecovery({
      currentUserId: USER,
      record: record({ userId: OTHER_USER }),
      status: statusFetch({
        snapshot: { status: "committed", received: [0, 1, 2], totalChunks: 3, committed: { id: "save-x" } },
      }),
      selection: null,
    });
    expect(decision.action).toBe("ignore");
  });

  it("还没查过状态：先去查（check）", () => {
    const decision = decideRecovery({ currentUserId: USER, record: record(), status: statusFetch(), selection: null });
    expect(decision.action).toBe("check");
  });

  it("查询网络失败：原样保留错误文本，不清记录", () => {
    const decision = decideRecovery({
      currentUserId: USER,
      record: record(),
      status: statusFetch({ error: "Failed to fetch", httpStatus: null }),
      selection: null,
    });
    expect(decision).toEqual({ action: "status-unknown", error: "Failed to fetch" });
  });

  it("批次 404：清理记录并提示过期", () => {
    const decision = decideRecovery({
      currentUserId: USER,
      record: record(),
      status: statusFetch({ error: "分片批次不存在（可能已过期）", httpStatus: 404 }),
      selection: null,
    });
    expect(decision.action).toBe("missing");
  });

  it("批次 410：同样按过期清理", () => {
    const decision = decideRecovery({
      currentUserId: USER,
      record: record(),
      status: statusFetch({ error: "批次已过期", httpStatus: 410 }),
      selection: null,
    });
    expect(decision.action).toBe("missing");
  });

  it("已取消/已过期：清理记录", () => {
    for (const s of ["cancelled", "expired"] as const) {
      const decision = decideRecovery({
        currentUserId: USER,
        record: record(),
        status: statusFetch({ snapshot: { status: s, received: [], totalChunks: 3 } }),
        selection: null,
      });
      expect(decision.action).toBe("missing");
    }
  });

  it("committed：取原回执，不重新建档", () => {
    const decision = decideRecovery({
      currentUserId: USER,
      record: record(),
      status: statusFetch({
        snapshot: { status: "committed", received: [0, 1, 2], totalChunks: 3, committed: { id: "save-1" } },
      }),
      selection: null,
    });
    expect(decision).toEqual({ action: "use-receipt", saveId: "save-1" });
  });

  it("committed 但缺回执：不清成「没导入」，而是清理并提示", () => {
    const decision = decideRecovery({
      currentUserId: USER,
      record: record(),
      status: statusFetch({ snapshot: { status: "committed", received: [0, 1, 2], totalChunks: 3 } }),
      selection: null,
    });
    expect(decision.action).toBe("missing");
  });

  it("committed 且用户重选的是另一个文件：先确认旧回执，再问是否另导入", () => {
    const decision = decideRecovery({
      currentUserId: USER,
      record: record(),
      status: statusFetch({
        snapshot: { status: "committed", received: [0, 1, 2], totalChunks: 3, committed: { id: "save-1" } },
      }),
      selection: fp({ sha256: SHA_C }),
    });
    expect(decision.action).toBe("committed-new-file");
    if (decision.action === "committed-new-file") expect(decision.saveId).toBe("save-1");
  });

  it("ready：重试同一个 commit（页面加载时不需要文件）", () => {
    const decision = decideRecovery({
      currentUserId: USER,
      record: record(),
      status: statusFetch({ snapshot: { status: "ready", received: [0, 1, 2], totalChunks: 3 } }),
      selection: null,
    });
    expect(decision).toEqual({ action: "retry-commit" });
  });

  it("ready 且重选的还是同一文件：同样是重试 commit", () => {
    const decision = decideRecovery({
      currentUserId: USER,
      record: record(),
      status: statusFetch({ snapshot: { status: "ready", received: [0, 1, 2], totalChunks: 3 } }),
      selection: fp({ lastModified: 5 }),
    });
    expect(decision).toEqual({ action: "retry-commit" });
  });

  it("open 且还没重选文件：提示重新选择同一文件（need-file）", () => {
    const decision = decideRecovery({
      currentUserId: USER,
      record: record(),
      status: statusFetch({ snapshot: { status: "open", received: [0, 1], totalChunks: 3 } }),
      selection: null,
    });
    expect(decision).toEqual({ action: "need-file", received: 2, totalChunks: 3 });
  });

  it("open 且指纹相符：从 received.length 续传缺片", () => {
    const decision = decideRecovery({
      currentUserId: USER,
      record: record(),
      status: statusFetch({ snapshot: { status: "open", received: [0, 1], totalChunks: 3 } }),
      selection: fp({ lastModified: 123 }),
    });
    expect(decision).toEqual({ action: "resume", nextIndex: 2, totalChunks: 3 });
  });

  it("open 且一片都没收到：从第 0 片开始续传", () => {
    const decision = decideRecovery({
      currentUserId: USER,
      record: record(),
      status: statusFetch({ snapshot: { status: "open", received: [], totalChunks: 3 } }),
      selection: fp(),
    });
    expect(decision).toEqual({ action: "resume", nextIndex: 0, totalChunks: 3 });
  });

  it("open 且重选文件指纹不符：不悄悄续传，要求用户明确选择", () => {
    const decision = decideRecovery({
      currentUserId: USER,
      record: record(),
      status: statusFetch({ snapshot: { status: "open", received: [0, 1], totalChunks: 3 } }),
      selection: fp({ sha256: SHA_C }),
    });
    expect(decision.action).toBe("mismatch");
  });

  it("ready 且重选文件指纹不符：也不能把旧批次当新文件提交", () => {
    const decision = decideRecovery({
      currentUserId: USER,
      record: record(),
      status: statusFetch({ snapshot: { status: "ready", received: [0, 1, 2], totalChunks: 3 } }),
      selection: fp({ sha256: SHA_C }),
    });
    expect(decision.action).toBe("mismatch");
  });

  it("已收分片不连续：不拿它拼归档，清理记录", () => {
    const decision = decideRecovery({
      currentUserId: USER,
      record: record(),
      status: statusFetch({ snapshot: { status: "open", received: [0, 2], totalChunks: 3 } }),
      selection: fp(),
    });
    expect(decision.action).toBe("missing");
  });

  it("记录与批次分片数不一致：不拿错批次回执冒充本次导入", () => {
    const decision = decideRecovery({
      currentUserId: USER,
      record: record({ totalChunks: 4 }),
      status: statusFetch({ snapshot: { status: "open", received: [0], totalChunks: 3 } }),
      selection: fp(),
    });
    expect(decision.action).toBe("missing");
  });

  it("片已收满但仍标 open（旧数据）：直接重试 commit", () => {
    const decision = decideRecovery({
      currentUserId: USER,
      record: record(),
      status: statusFetch({ snapshot: { status: "open", received: [0, 1, 2], totalChunks: 3 } }),
      selection: fp(),
    });
    expect(decision).toEqual({ action: "retry-commit" });
  });
});

describe("已收分片连续性判定", () => {
  it("0..n-1 的前缀算连续", () => {
    expect(isContiguousPrefix([], 3)).toBe(true);
    expect(isContiguousPrefix([0], 3)).toBe(true);
    expect(isContiguousPrefix([0, 1, 2], 3)).toBe(true);
  });

  it("乱序、重复、越界都算不连续", () => {
    expect(isContiguousPrefix([0, 2], 3)).toBe(false);
    expect(isContiguousPrefix([1], 3)).toBe(false);
    expect(isContiguousPrefix([0, 0], 3)).toBe(false);
    expect(isContiguousPrefix([0, 1, 2, 3], 3)).toBe(false);
  });
});
