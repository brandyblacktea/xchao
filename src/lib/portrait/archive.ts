/**
 * 存档的完整归档：世界 + 媒体 + 立绘元数据（审阅 F3）。
 *
 * ## 为什么需要它
 *
 * 立绘的字节在 `save_file`（`portraits/…`），标签与「当前选中」在 `portrait` 表。
 * 而原来的导出只吐 `world.json`、导入只写 `world.json`——于是「导出再导入」之后
 * **图库和当前选择全丢**。审阅用真实 export handler + importWorld 复现了这一点。
 *
 * 「与 world.json 同一个 blob 表」只说明**存储**统一了，不等于**生命周期**接通了。
 *
 * ## 格式（`format: "archive-v1"`）
 *
 * ```json
 * {
 *   "format": "archive-v1",
 *   "world": { … },            // 解析后的 world（不含 org_ext 之外的媒体引用）
 *   "portraits": [             // 元数据：谁的、什么标签、是否选中
 *     { "key": "c_…", "outfit": "朝服", "expression": "平静", "state": "常态",
 *       "width": 1024, "height": 1536, "selected": true, "source": "manual",
 *       "file": "portraits/base64…png" }
 *   ],
 *   "files": { "portraits/….png": "<base64>" }   // 媒体字节
 * }
 * ```
 *
 * ## 兼容
 *
 * - **旧 JSON（就是一份 `world.json`）仍可直接导入**：识别不出 `format` 就按旧路径走，
 *   图库为空（与导入前一致，不会报错）。
 * - 导入时**人物键要重映射**：归档里的稳定 ID 属于旧存档，导入到新档会换 ID
 *   （`seedOrgExt` 用新档命名空间播种）。所以导入时按 `engineName` 重新绑定；
 *   绑不上的（归档里有、新档没这个人）**明确报出来**，不静默丢。
 */

import { and, eq, inArray } from "drizzle-orm";

import { getDb } from "@/db";
import { portrait, save, saveFile } from "@/db/schema";
import { loadDir, sha256, writeDir, type Tx } from "@/engine-client/dir";
import { readOrgExt, type OrgExt } from "@/lib/org/schema";

/** 归档格式标识。改结构要升版本并保留旧版的读路径。 */
export const ARCHIVE_FORMAT = "archive-v1";

/** 媒体前缀（与 `engine-client/run.ts` 的 `isMediaPath` 同一口径）。 */
const MEDIA_PREFIX = "portraits/";

export interface ArchivePortrait {
  /** 归档时的人物键（可能是旧档的稳定 ID 或姓名） */
  key: string;
  /** 归档时的人物名——导入时用它重新绑定到新档的稳定 ID */
  engineName: string | null;
  outfit: string;
  expression: string;
  state: string;
  width: number;
  height: number;
  selected: boolean;
  source: string;
  /** 在 `files` 里的路径 */
  file: string;
}

export interface Archive {
  format: typeof ARCHIVE_FORMAT;
  /**
   * `world.json` 的**原始字节**（base64）。
   *
   * 为什么不是解析后的对象：解析再序列化会丢 int/float 的区别（`400` → `400.0`）、
   * 键序与分隔符也可能变，于是「导出 → 导入」的 sha256 对不上。
   * 既有契约里那条「往返 sha256 一致」必须保住，所以这里存字节。
   *
   * 读者（导入侧）自己 `JSON.parse` 一次只为拿 `turn` 与 `org_ext`，写库时仍用原始字节。
   */
  worldBytes: string;
  portraits: ArchivePortrait[];
  files: Record<string, string>; // base64
}

/** 判断一段字节是不是完整归档（否则按旧 JSON 存档处理）。 */
export function isArchive(parsed: unknown): parsed is Archive {
  return Boolean(parsed)
    && typeof parsed === "object"
    && (parsed as { format?: unknown }).format === ARCHIVE_FORMAT;
}

/**
 * 导出：把这份存档打成完整归档。
 *
 * 只读，不改库。媒体从 `save_file` 取（与引擎目录同一份），所以导出的是**真实字节**。
 */
export async function exportArchive(saveId: string, userId: string): Promise<Archive> {
  const db = getDb();
  const dir = await loadDir(db, saveId);
  const rawWorld = dir["world.json"];
  if (!rawWorld) throw new Error("该存档还没有 world.json");
  const world = JSON.parse(rawWorld.toString("utf8")) as Record<string, unknown>;

  const ext = readOrgExt(world);
  const nameOf = new Map<string, string>();
  if (ext) for (const c of ext.characters) nameOf.set(c.id, c.engineName);

  const rows = await db
    .select()
    .from(portrait)
    .where(eq(portrait.saveId, saveId));

  const files: Record<string, string> = {};
  const portraits: ArchivePortrait[] = [];
  for (const r of rows) {
    const bytes = dir[r.path];
    if (!bytes) continue; // 行在、字节不在：不把坏引用写进归档
    files[r.path] = bytes.toString("base64");
    portraits.push({
      // 用**规范化身份**导出：导入侧按它（或 engineName）重绑，两种写法都能对上
      key: r.characterId,
      engineName: nameOf.get(r.characterId)
        ?? (ext && ext.characters.some((c) => c.engineName === r.characterId) ? r.characterId : null),
      outfit: r.outfit,
      expression: r.expression,
      state: r.state,
      width: r.width,
      height: r.height,
      selected: r.selected,
      source: r.source,
      file: r.path,
    });
  }

  return { format: ARCHIVE_FORMAT, worldBytes: rawWorld.toString("base64"), portraits, files };
}

export interface ImportArchiveResult {
  /** 归档里有、但新档找不到对应人物的条目（明确报出，不静默丢） */
  unmapped: { key: string; engineName: string | null; outfit: string }[];
  portraits: number;
}

/**
 * 导入归档的**媒体与元数据**部分。
 *
 * 调用方已把 `world` 写进新档（`importWorld` 那条路），这里只补：
 * 1. 媒体字节进新档的 `save_file`；
 * 2. `portrait` 行，**人物键按 `engineName` 重新绑定**到新档的稳定 ID。
 *
 * 为什么必须重映射：`seedOrgExt` 用**存档命名空间**生成 ID，同一人物在不同存档里
 * 稳定 ID 不同。直接把旧 ID 写进新档，页面按新 ID 查就查不到——又回到
 * 「传上去了却显示不出来」那个坑。
 */
export async function importArchiveMedia(
  tx: Tx,
  newSaveId: string,
  archive: Pick<Archive, "portraits" | "files">,
  newWorld: Record<string, unknown>,
): Promise<ImportArchiveResult> {
  const ext = readOrgExt(newWorld);
  const byName = new Map<string, string>();
  const byId = new Set<string>();
  if (ext) {
    for (const c of ext.characters) {
      byName.set(c.engineName, c.id);
      byId.add(c.id);
    }
  }

  /**
   * 归档条目 → 新档的**规范化身份**（`portrait.character_id`）。
   *
   * 优先按 `engineName` 重绑（跨存档稳定 ID 不同）；没有姓名可依据时才沿用同 ID；
   * 旧档（无 org_ext）键就是姓名。绑不上返回 null，由调用方报 `unmapped`。
   */
  const bind = (p: ArchivePortrait): string | null => {
    if (p.engineName && byName.has(p.engineName)) return byName.get(p.engineName)!;
    if (byId.has(p.key)) return p.key;
    if (!ext && p.key) return p.key;
    return null;
  };

  const unmapped: ImportArchiveResult["unmapped"] = [];
  const seenCombo = new Set<string>();
  let imported = 0;

  for (const p of archive.portraits) {
    const key = bind(p);
    if (!key) {
      unmapped.push({ key: p.key, engineName: p.engineName, outfit: p.outfit });
      continue;
    }
    const bytesB64 = archive.files[p.file];
    if (!bytesB64) continue;
    const bytes = Buffer.from(bytesB64, "base64");

    // 新档里媒体路径用新 ID 重命名，避免与归档里的旧路径混在一起
    const ext2 = p.file.split(".").pop() ?? "png";
    const newPath = `${MEDIA_PREFIX}${crypto.randomUUID()}.${ext2}`;

    await tx
      .insert(saveFile)
      .values({ saveId: newSaveId, path: newPath, content: bytes, size: bytes.length, sha256: sha256(bytes) })
      .onConflictDoUpdate({
        target: [saveFile.saveId, saveFile.path],
        set: { content: bytes, size: bytes.length, sha256: sha256(bytes) },
      });

    // 同一角色同组合只留一张（归档可能含重叠写法，例如姓名行 + 稳定 ID 行）
    const combo = `${key}|${p.outfit}|${p.expression}|${p.state}`;
    if (seenCombo.has(combo)) continue;
    seenCombo.add(combo);

    await tx
      .insert(portrait)
      .values({
        saveId: newSaveId,
        // 规范化身份（唯一性以它为准）；原始写法留痕
        characterId: key,
        characterKey: p.key,
        outfit: p.outfit,
        expression: p.expression,
        state: p.state,
        path: newPath,
        width: p.width,
        height: p.height,
        selected: false, // 先全 false，下面按 selected 挑一条真的选中
        source: p.source,
      })
      .onConflictDoNothing();
    imported += 1;
  }

  // 每个角色只让一条 selected（归档里理论上已经如此，但合并写法可能破例）
  const picked = new Map<string, ArchivePortrait>();
  for (const p of archive.portraits) {
    if (!p.selected) continue;
    const key = bind(p);
    if (!key) continue;
    if (!picked.has(key)) picked.set(key, p);
  }
  for (const [key, p] of picked) {
    const rows = await tx
      .select({ id: portrait.id, outfit: portrait.outfit, expression: portrait.expression, state: portrait.state })
      .from(portrait)
      .where(and(eq(portrait.saveId, newSaveId), eq(portrait.characterId, key)));
    const hit = rows.find((r) => r.outfit === p.outfit && r.expression === p.expression && r.state === p.state);
    if (!hit) continue;
    await tx
      .update(portrait)
      .set({ selected: false })
      .where(and(eq(portrait.saveId, newSaveId), eq(portrait.characterId, key)));
    await tx.update(portrait).set({ selected: true, source: p.source }).where(eq(portrait.id, hit.id));
  }

  return { unmapped, portraits: imported };
}

/**
 * 一次性把归档导入成新档。
 *
 * 与 `importWorld` 分开写，是为了让「旧 JSON 导入」那条路保持原样
 * （`importWorld` 一个字节都不改），归档这条路额外带媒体。
 */
export async function importArchive(
  userId: string,
  name: string,
  bytes: Buffer,
  rulesVersionOf: () => Promise<string>,
): Promise<{ id: string; name: string; turn: number; portraits: number; unmapped: ImportArchiveResult["unmapped"] }> {
  const parsed = JSON.parse(bytes.toString("utf8")) as unknown;
  if (!isArchive(parsed)) throw new Error("不是完整归档（缺少 format 标识）");

  // 原始字节原样入库（不重新序列化，sha256 才可比）
  const worldBytes = Buffer.from(parsed.worldBytes, "base64");
  const parsedWorld = JSON.parse(worldBytes.toString("utf8")) as Record<string, unknown>;
  const turn = Number((parsedWorld as { turn?: unknown }).turn ?? 0);
  if (!Number.isFinite(turn)) throw new Error("归档里的 world 缺少 turn 字段");

  const db = getDb();
  const [row] = await db
    .insert(save)
    .values({ userId, name, rulesVersion: await rulesVersionOf() })
    .returning();
  if (!row) throw new Error("建档失败：save 表没有返回行");

  let result: ImportArchiveResult = { unmapped: [], portraits: 0 };
  await db.transaction(async (tx) => {
    await writeDir(tx, row.id, { "world.json": worldBytes });
    await tx.update(save).set({ version: 1, lastKind: "import" }).where(eq(save.id, row.id));
    result = await importArchiveMedia(tx, row.id, parsed, parsedWorld);
  });

  return { id: row.id, name, turn, portraits: result.portraits, unmapped: result.unmapped };
}

/** 归档里某个路径是不是媒体（导出/导入两边共用同一判定）。 */
export function isArchiveMedia(path: string): boolean {
  return path.startsWith(MEDIA_PREFIX);
}

/** 供测试与界面用：某存档的媒体路径列表。 */
export async function mediaPaths(saveId: string): Promise<string[]> {
  const dir = await loadDir(getDb(), saveId);
  return Object.keys(dir).filter(isArchiveMedia);
}

void inArray;
