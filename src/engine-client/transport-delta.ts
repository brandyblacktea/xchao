import { isEventArchivePath } from "./event-archive";
import type { Db } from "@/db";
import { assertReadOnlyVersionGate, readVersionBindingFromDir } from "@/lib/versioning/gate";
import type { VersionBindingRecord } from "@/lib/versioning/schema";
import type { EngineFiles } from "./client";
import { dirToPayload, listDirEntries, loadFiles, type DirEntry, type DirDelta, type DirMap, type Tx } from "./dir";
import { isNonEnginePath, latestBackupSort } from "./run";

/**
 * 路径选择计算结果：
 * 明确区分 pathsToLoad（从 DB 取）与 pathsToSend（发往引擎）。
 */
export interface SelectTransportResult {
  /** 需要从数据库 SELECT content 的路径集合（含门禁文件） */
  pathsToLoad: string[];
  /** 经过运输隔离、真正送入引擎 files 载荷的路径集合 */
  pathsToSend: string[];
  /** 识别出的最新备份（JSON 必定存在，配套 NPZ 仅在库中存在时提供） */
  latestBackup: {
    jsonPath: string;
    npzPath?: string;
  } | null;
}

/**
 * 引擎输入路径按需选择算子（纯函数 · 方案 §3.2）。
 *
 * 契约：
 * 1. system/version_binding.json 进 pathsToLoad 做门禁判定，绝不进 pathsToSend（运输隔离）；
 * 2. 备份以 JSON 为唯一计数单元，严格只取按时间顺序最新的 1 份；若库中存在配套 NPZ 则一并加入；
 * 3. 保守回退（Conservative Passthrough）：除非引擎前缀（portraits/、upgrades/、system/）与
 *    历史旧备份及 events/arch- 因果归档外，其余所有引擎路径（world.json、log.md、abm_state.npz、ticks.jsonl、open_cache.json、
 *    inbox/**、huishang/**、.auto.lock 及未来引擎文件）默认全部加载并送入。
 */
export function selectEnginePathsForTransport(
  entries: DirEntry[] | string[],
  _context?: { kind?: string; isUndo?: boolean }
): SelectTransportResult {
  const paths: string[] = entries.map((e) => (typeof e === "string" ? e : e.path));
  const pathSet = new Set(paths);
  const pathsToLoad = new Set<string>();

  // 1. 系统版本门禁元数据：进 pathsToLoad 供 TS 锁内判定，绝不进 pathsToSend
  if (pathSet.has("system/version_binding.json")) {
    pathsToLoad.add("system/version_binding.json");
  }

  // 2. 核心状态与日志
  if (pathSet.has("world.json")) pathsToLoad.add("world.json");
  if (pathSet.has("log.md")) pathsToLoad.add("log.md");

  // 3. 社会模拟层：库中存在 abm_state.npz 时加载
  if (pathSet.has("abm_state.npz")) pathsToLoad.add("abm_state.npz");

  // 4. 备份处理：以 JSON 为唯一计数单元，排序严格取最新 1 份
  const backupJsons = paths
    .filter((p) => p.startsWith("backups/") && p.endsWith(".json"))
    .sort(latestBackupSort);

  let latestBackup: SelectTransportResult["latestBackup"] = null;
  const latestJson = backupJsons[backupJsons.length - 1];
  if (latestJson) {
    pathsToLoad.add(latestJson);
    const companionNpz = latestJson.replace(/\.json$/, ".npz");
    const hasNpz = pathSet.has(companionNpz);
    if (hasNpz) {
      pathsToLoad.add(companionNpz);
    }
    latestBackup = {
      jsonPath: latestJson,
      npzPath: hasNpz ? companionNpz : undefined,
    };
  }

  // 5. 保守回退：排除旧备份、Web 前缀与因果归档，其余引擎路径加载并送入
  for (const p of pathSet) {
    if (p.startsWith("backups/")) continue;
    if (isNonEnginePath(p)) continue;
    if (isEventArchivePath(p)) continue;
    pathsToLoad.add(p);
  }

  // 6. 发送集合：严格排除非引擎前缀
  const pathsToSend = Array.from(pathsToLoad).filter((p) => !isNonEnginePath(p));

  return {
    pathsToLoad: Array.from(pathsToLoad),
    pathsToSend,
    latestBackup,
  };
}

export interface ComputeDirDeltaInput {
  existingEntries: DirEntry[] | string[];
  sentPaths: string[] | Set<string>;
  returnedFiles: DirMap;
  isUndo?: boolean;
  latestBackup?: { jsonPath: string; npzPath?: string } | null;
}

/**
 * 显式增量差分与删除计算算子（纯函数 · 方案 §3.3）。
 *
 * 契约：
 * 1. 送给引擎的普通文件（非 backups/），引擎回包未返回，视为被引擎就地删除；
 * 2. 撤销（isUndo）：最新备份未在回包中，记入 deletes；若撤销使 ABM 消失，abm_state.npz 记入 deletes；
 * 3. 轮转（保留 10 份）：按 JSON 计数，超出的旧备份记入 deletes；若库中存在配套 NPZ，联动记入 deletes；
 * 4. 非引擎路径绝对免疫：严禁包含任何 isNonEnginePath 为真的路径；
 * 5. 冲突安全断言：upserts 与 deletes 若有交集，抛错中止。
 */
export function computeDirDelta(input: ComputeDirDeltaInput): DirDelta {
  const { existingEntries, sentPaths, returnedFiles, isUndo, latestBackup } = input;
  const existingPaths = existingEntries.map((e) => (typeof e === "string" ? e : e.path));
  const existingPathSet = new Set(existingPaths);
  const sentPathSet = sentPaths instanceof Set ? sentPaths : new Set(sentPaths);
  const deletes = new Set<string>();

  // 规则 1：送给引擎的非备份普通文件，引擎明确未返回（如 open_cache.json、.auto.lock）
  for (const p of sentPathSet) {
    if (!p.startsWith("backups/") && !isNonEnginePath(p) && !(p in returnedFiles)) {
      deletes.add(p);
    }
  }

  // 规则 2：撤销消费（undo 成功后，最新备份被物理消费）
  if (isUndo && latestBackup) {
    if (!(latestBackup.jsonPath in returnedFiles)) {
      deletes.add(latestBackup.jsonPath);
    }
    if (latestBackup.npzPath && !(latestBackup.npzPath in returnedFiles)) {
      deletes.add(latestBackup.npzPath);
    }
  }

  // 规则 2b：撤销后若 abm_state.npz 消失（退回至 ABM 关闭前状态，sim.py:1043）
  if (isUndo && existingPathSet.has("abm_state.npz") && !("abm_state.npz" in returnedFiles)) {
    deletes.add("abm_state.npz");
  }

  // 规则 3：备份轮转（以 JSON 为唯一计数单元，仅保留最新 10 份）
  const remainingExistingJsons = existingPaths
    .filter((p) => p.startsWith("backups/") && p.endsWith(".json") && !deletes.has(p));

  const newReturnedJsons = Object.keys(returnedFiles)
    .filter((p) => p.startsWith("backups/") && p.endsWith(".json"));

  const allBackupJsons = Array.from(new Set([...remainingExistingJsons, ...newReturnedJsons]))
    .sort(latestBackupSort);

  if (allBackupJsons.length > 10) {
    const staleJsons = allBackupJsons.slice(0, allBackupJsons.length - 10);
    for (const staleJson of staleJsons) {
      deletes.add(staleJson);
      // 配套 NPZ 联动删除：库中存在或引擎回传中存在才删除，不强制要求所有备份都有 NPZ
      const staleNpz = staleJson.replace(/\.json$/, ".npz");
      if (existingPathSet.has(staleNpz) || staleNpz in returnedFiles) {
        deletes.add(staleNpz);
      }
    }
  }

  // 规则 4：非引擎路径绝对免疫
  for (const d of Array.from(deletes)) {
    if (isNonEnginePath(d)) {
      deletes.delete(d);
    }
  }

  // 规则 5：upserts 与 deletes 冲突检查
  for (const path of Object.keys(returnedFiles)) {
    if (deletes.has(path)) {
      throw new Error(`DirDelta 冲突：路径 ${path} 同时存在于 upserts 和 deletes`);
    }
  }

  return {
    upserts: returnedFiles,
    deletes: Array.from(deletes),
  };
}

/** 辅助纯函数：把 DirDelta 应用到内存目录上（供测试与等价性比对使用） */
export function applyDeltaToDir(before: DirMap, delta: DirDelta): DirMap {
  const result: DirMap = { ...before };
  for (const [p, buf] of Object.entries(delta.upserts)) {
    result[p] = buf;
  }
  for (const p of delta.deletes ?? []) {
    delete result[p];
  }
  return result;
}

/**
 * 传输文件装载结果契约
 */
export interface LoadedTransportResult {
  existingEntries: DirEntry[];
  pathsToLoad: string[];
  pathsToSend: string[];
  latestBackup: SelectTransportResult["latestBackup"];
  loadedFiles: DirMap;
  filesToSend: DirMap;
  payload: EngineFiles;
  binding: VersionBindingRecord | null;
  artifactId?: string;
}

export interface LoadTransportOptions {
  kind?: string;
  isUndo?: boolean;
  artifactId?: string;
}

/**
 * 按传输规则从数据库装载要送进引擎的文件集合（方案 §3.2）。
 * 供 dispatchInSaveTx、runInSaveTx、trialRunEngine 统一共用，保证送入集合 100% 完全一致。
 */
export async function loadEngineTransportFiles(
  dbOrTx: Db | Tx,
  saveId: string,
  options?: LoadTransportOptions,
): Promise<LoadedTransportResult> {
  const isUndo = options?.isUndo ?? false;
  const existingEntries = await listDirEntries(dbOrTx, saveId);
  const { pathsToLoad, pathsToSend, latestBackup } = selectEnginePathsForTransport(existingEntries, {
    kind: options?.kind,
    isUndo,
  });
  const loadedFiles = await loadFiles(dbOrTx, saveId, pathsToLoad);
  assertReadOnlyVersionGate(loadedFiles);
  const binding = readVersionBindingFromDir(loadedFiles);
  const artifactId = options?.artifactId ?? binding?.artifactId;

  const filesToSend: DirMap = {};
  for (const p of pathsToSend) {
    if (loadedFiles[p] !== undefined) {
      filesToSend[p] = loadedFiles[p]!;
    }
  }
  const payload = dirToPayload(filesToSend);

  return {
    existingEntries,
    pathsToLoad,
    pathsToSend,
    latestBackup,
    loadedFiles,
    filesToSend,
    payload,
    binding,
    artifactId,
  };
}

