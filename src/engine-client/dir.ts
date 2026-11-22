import { createHash } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";

import type { Db } from "@/db";
import { saveFile, worldState } from "@/db/schema";

import type { EngineFiles } from "./client";

/**
 * 存档工作目录 ⇄ Postgres。
 *
 * **整目录快照，不逐个列举文件。** 引擎写什么就存什么：`world.json`、`log.md`、
 * `backups/`、`abm_state.npz`、`open_cache.json`、`ticks.jsonl`、`inbox/`、`.auto.lock`。
 * 白名单式列举迟早会漏（引擎加一个文件就得改一次落盘层），所以这里只认「路径 → 字节」。
 *
 * `world_state` 是给查询用的投影（turn / date / world_json），与目录快照在同一个事务里写，
 * 二者不会漂。权威仍是 `world.json` 的原文——`dumps_world` 的输出保留 int/float 区别，
 * 反序列化再序列化会变。
 */

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type DirMap = Record<string, Buffer>;

export function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/** 从库里取出整份目录（路径 → 字节）。 */
export async function loadDir(db: Db | Tx, saveId: string): Promise<DirMap> {
  const rows = await db.select().from(saveFile).where(eq(saveFile.saveId, saveId));
  const out: DirMap = {};
  for (const row of rows) out[row.path] = toBuffer(row.content);
  return out;
}

/**
 * 只读取**指定路径**的文件内容（只读路径专用）。
 *
 * 与 `loadDir` 的区别：`loadDir` 一次取整个档案目录；很多只读页面其实只要
 * `world.json` 或 `log.md`，却会把 `backups/`（每份还带 ABM `.npz`）、
 * `portraits/` 图片、`abm_state.npz` 一起从数据库拖出来——这是 Neon 流量
 * 超额的主因。这里只 select 调用方点名的路径，不会读到别的大字段。
 *
 * 返回形状与 `loadDir` 一致（路径 → 字节）；点名但库里没有的路径不会出现在表里。
 */
export async function loadFiles(db: Db | Tx, saveId: string, paths: string[]): Promise<DirMap> {
  if (paths.length === 0) return {};
  const rows = await db
    .select({ path: saveFile.path, content: saveFile.content })
    .from(saveFile)
    .where(and(eq(saveFile.saveId, saveId), inArray(saveFile.path, paths)));
  const out: DirMap = {};
  for (const row of rows) out[row.path] = toBuffer(row.content);
  return out;
}

/**
 * 只取目录**清单**（路径 + 大小），不取 `content`。
 *
 * 快照列表这类只读路径只需要知道有哪些备份文件、多大，不需要读文件正文。
 */
export async function listDirPaths(db: Db | Tx, saveId: string): Promise<{ path: string; size: number }[]> {
  return db
    .select({ path: saveFile.path, size: saveFile.size })
    .from(saveFile)
    .where(eq(saveFile.saveId, saveId));
}

/** 存档内单条文件的轻量元数据摘要（绝对不查询 content 字段） */
export interface DirEntry {
  path: string;
  size: number;
  sha256: string;
}

/** 显式增量写入载荷契约 */
export interface DirDelta {
  /** 需要新增或就地更新的文件字典（路径 → 二进制字节） */
  upserts: DirMap;
  /** 必须显式删除的相对路径数组 */
  deletes?: string[];
}

/**
 * 只取目录元数据清单（路径 + 大小 + sha256），不取 content 大字段。
 */
export async function listDirEntries(db: Db | Tx, saveId: string): Promise<DirEntry[]> {
  return db
    .select({
      path: saveFile.path,
      size: saveFile.size,
      sha256: saveFile.sha256,
    })
    .from(saveFile)
    .where(eq(saveFile.saveId, saveId));
}

/** 转成引擎传输用的 base64 表。 */
export function dirToPayload(dir: DirMap): EngineFiles {
  const out: EngineFiles = {};
  for (const [path, buf] of Object.entries(dir)) out[path] = buf.toString("base64");
  return out;
}

/** 传输回来的 base64 表转回字节。 */
export function payloadToDir(files: EngineFiles): DirMap {
  const out: DirMap = {};
  for (const [path, b64] of Object.entries(files)) out[path] = Buffer.from(b64, "base64");
  return out;
}

/**
 * 把整份目录写回：新增/改动按 sha256 判断，库里多出来的路径删掉。
 * 只动这一个 save 的行；`world_state` 投影同步更新。
 */
export async function writeDir(tx: Tx, saveId: string, dir: DirMap): Promise<void> {
  const existing = await tx
    .select({ path: saveFile.path, sha256: saveFile.sha256 })
    .from(saveFile)
    .where(eq(saveFile.saveId, saveId));
  const known = new Map(existing.map((r) => [r.path, r.sha256]));

  for (const [path, buf] of Object.entries(dir)) {
    const digest = sha256(buf);
    if (known.get(path) === digest) continue; // 没变就不写，省一次大字段更新
    await tx
      .insert(saveFile)
      .values({ saveId, path, content: buf, size: buf.length, sha256: digest })
      .onConflictDoUpdate({
        target: [saveFile.saveId, saveFile.path],
        set: { content: buf, size: buf.length, sha256: digest, updatedAt: sql`now()` },
      });
  }

  const stale = [...known.keys()].filter((p) => !(p in dir));
  for (const path of stale) {
    await tx.delete(saveFile).where(sql`${saveFile.saveId} = ${saveId} and ${saveFile.path} = ${path}`);
  }

  await syncWorldState(tx, saveId, dir);
}

/**
 * 显式增量写回：仅更新 upserts 中的文件（sha256 相同则跳过），仅删除 deletes 中的路径。
 * 未在 upserts 或 deletes 中提及的既有文件 100% 原样保留。
 */
export async function writeDirDelta(tx: Tx, saveId: string, delta: DirDelta): Promise<void> {
  const { upserts, deletes = [] } = delta;

  // 1. 安全前置检查：严禁同一路径既在 upserts 又在 deletes
  const deleteSet = new Set(deletes);
  for (const path of Object.keys(upserts)) {
    if (deleteSet.has(path)) {
      throw new Error(`DirDelta 冲突：路径 ${path} 同时存在于 upserts 和 deletes`);
    }
  }

  // 2. 仅针对 upserts 中涉及的路径查验既有哈希（按需查哈希，不扫全表）
  const upsertPaths = Object.keys(upserts);
  const existingMap = new Map<string, string>();
  if (upsertPaths.length > 0) {
    const existing = await tx
      .select({ path: saveFile.path, sha256: saveFile.sha256 })
      .from(saveFile)
      .where(and(eq(saveFile.saveId, saveId), inArray(saveFile.path, upsertPaths)));
    for (const r of existing) existingMap.set(r.path, r.sha256);
  }

  // 3. 按需执行写入（哈希相同跳过）
  for (const [filePath, buf] of Object.entries(upserts)) {
    const digest = sha256(buf);
    if (existingMap.get(filePath) === digest) continue;
    await tx
      .insert(saveFile)
      .values({ saveId, path: filePath, content: buf, size: buf.length, sha256: digest })
      .onConflictDoUpdate({
        target: [saveFile.saveId, saveFile.path],
        set: { content: buf, size: buf.length, sha256: digest, updatedAt: sql`now()` },
      });
  }

  // 4. 显式删除（按名单精确删除，严禁隐式全表差集）
  const deleteList = Array.from(deleteSet);
  if (deleteList.length > 0) {
    await tx
      .delete(saveFile)
      .where(and(eq(saveFile.saveId, saveId), inArray(saveFile.path, deleteList)));
  }

  // 5. world_state 投影同步：仅当 upserts 中包含 world.json 时触发更新
  if (upserts["world.json"]) {
    await syncWorldState(tx, saveId, upserts);
  }
}

/**
 * `world.json` → `world_state` 轻量索引投影。
 * 目录里没有 world.json 时（如 init 之前）跳过。
 * 完整原始字节已存 `save_file(path='world.json')`，此处不再重复写入整份文本与整棵 JSON，
 * 仅保留 `turn` / `dateLabel` 及兼容 `NOT NULL` 约束的轻量摘要（SPEC §5.4）。
 */
async function syncWorldState(tx: Tx, saveId: string, dir: DirMap): Promise<void> {
  const raw = dir["world.json"];
  if (!raw) return;
  const text = raw.toString("utf8");
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return; // 半截文件不写投影，留给下一次成功结算
  }
  const turn = typeof parsed.turn === "number" ? parsed.turn : 0;
  const dateLabel = typeof parsed.date === "string" ? parsed.date : "";
  const summary = { turn, date: dateLabel };

  await tx
    .insert(worldState)
    .values({ saveId, turn, dateLabel, worldText: "", worldJson: summary })
    .onConflictDoUpdate({
      target: worldState.saveId,
      set: { turn, dateLabel, worldText: "", worldJson: summary, updatedAt: sql`now()` },
    });
}

function toBuffer(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === "string") {
    // postgres.js 在少数配置下会把 bytea 当 `\x...` 十六进制串给出
    return value.startsWith("\\x") ? Buffer.from(value.slice(2), "hex") : Buffer.from(value, "utf8");
  }
  throw new Error("save_file.content 类型不认识：" + typeof value);
}
