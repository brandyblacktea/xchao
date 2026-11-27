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

import { getDb, type Db } from "@/db";
import { portrait, save, saveFile } from "@/db/schema";
import { listDirPaths, loadFiles, sha256, writeDir, type Tx } from "@/engine-client/dir";
import { readOrgExt, type OrgExt } from "@/lib/org/schema";
import { isPortraitRatio } from "./core";
import { MAX_PORTRAIT_BYTES, PortraitError, readImageSize, type PortraitMime } from "./store";

/** 归档格式标识。改结构要升版本并保留旧版的读路径。 */
export const ARCHIVE_FORMAT = "archive-v1";

/** 媒体前缀（与 `engine-client/run.ts` 的 `isMediaPath` 同一口径）。 */
const MEDIA_PREFIX = "portraits/";

const MIME_TO_EXT: Record<PortraitMime, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

export interface ArchivePortrait {
  /** 源行 id；导入时用来重绑 duplicate_of */
  id?: string;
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
  /** active / duplicate；旧归档没有这个字段时按 active 处理 */
  status?: "active" | "duplicate";
  /** 重复行指向的源行 id（归档内 id） */
  duplicateOf?: string | null;
  duplicateReason?: string | null;
  /** 图片字节 sha256，导入时逐张校验 */
  sha256?: string;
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
  /** 导出时发现但未写入归档的坏引用；不静默假装完整 */
  warnings?: string[];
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
 * 只读，不改库。媒体从 `save_file` 按需读取（只读 `world.json` 与当前立绘路径，
 * 不拖出 `backups/`、`abm_state.npz` 等历史大文件），所以导出的是**真实字节**。
 */
export async function exportArchive(
  saveId: string,
  userId: string,
  db: Db | Tx = getDb(),
): Promise<Archive> {
  void userId;
  const rows = await db
    .select()
    .from(portrait)
    .where(eq(portrait.saveId, saveId));

  const neededPaths = ["world.json", ...new Set(rows.map((r) => r.path))];
  const dir = await loadFiles(db, saveId, neededPaths);
  const rawWorld = dir["world.json"];
  if (!rawWorld) throw new Error("该存档还没有 world.json");
  const world = JSON.parse(rawWorld.toString("utf8")) as Record<string, unknown>;

  const ext = readOrgExt(world);
  const nameOf = new Map<string, string>();
  if (ext) for (const c of ext.characters) nameOf.set(c.id, c.engineName);

  const files: Record<string, string> = {};
  const portraits: ArchivePortrait[] = [];
  const warnings: string[] = [];
  for (const r of rows) {
    const bytes = dir[r.path];
    if (!bytes) {
      warnings.push(`立绘 ${r.id} 的字节缺失（${r.path}），未写入归档`);
      continue; // 行在、字节不在：不把坏引用写进归档，但用 warnings 明示
    }
    files[r.path] = bytes.toString("base64");
    portraits.push({
      id: r.id,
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
      status: (r.status as "active" | "duplicate") ?? "active",
      duplicateOf: r.duplicateOf,
      duplicateReason: r.duplicateReason,
      sha256: sha256(bytes),
      file: r.path,
    });
  }

  return {
    format: ARCHIVE_FORMAT,
    worldBytes: rawWorld.toString("base64"),
    portraits,
    files,
    ...(warnings.length ? { warnings } : {}),
  };
}

export interface ImportArchiveResult {
  /** 归档里有、但新档找不到对应人物的条目（明确报出，不静默丢） */
  unmapped: { key: string; engineName: string | null; outfit: string }[];
  portraits: number;
  /** 非人物映射类的告警（坏引用、duplicate_of 绑不上等），不静默吞掉 */
  warnings?: string[];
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
  const warnings: string[] = [];
  const seenCombo = new Set<string>();
  const sourceToNew = new Map<string, string>();
  const duplicateLinks: { newId: string; sourceDuplicateOf: string }[] = [];
  let imported = 0;

  for (const p of archive.portraits) {
    const key = bind(p);
    if (!key) {
      unmapped.push({ key: p.key, engineName: p.engineName, outfit: p.outfit });
      continue;
    }
    const bytesB64 =
      archive.files && typeof archive.files === "object" && Object.hasOwn(archive.files, p.file)
        ? archive.files[p.file]
        : undefined;
    if (typeof bytesB64 !== "string" || !bytesB64) {
      warnings.push(`归档条目 ${p.id ?? p.file} 缺少图片字节，未导入`);
      continue;
    }
    const bytes = Buffer.from(bytesB64, "base64");
    if (bytes.length === 0) {
      throw new PortraitError(`归档图片 ${p.file} 内容为空`);
    }
    if (bytes.length > MAX_PORTRAIT_BYTES) {
      throw new PortraitError(
        `归档图片 ${p.file} 体积超过上限（${bytes.length} > ${MAX_PORTRAIT_BYTES} 字节）`,
      );
    }
    const actualHash = sha256(bytes);
    if (p.sha256 && p.sha256 !== actualHash) {
      throw new Error(`归档图片 ${p.file} 的 sha256 不符（声明 ${p.sha256}，实际 ${actualHash}）`);
    }
    // 从实际图片头读取格式与宽高，防止归档伪造扩展名、嵌入非图片字节或绕过 2:3 约束
    const { size, mime } = readImageSize(bytes);
    if (!isPortraitRatio(size)) {
      throw new PortraitError(
        `归档图片 ${p.file} 尺寸 ${size.width}×${size.height} 不符合 2:3 竖向立绘比例`,
      );
    }

    // 新档里媒体路径用新 ID 与实测 MIME 白名单扩展名重命名，绝不信任归档内原扩展名
    const ext2 = MIME_TO_EXT[mime];
    const newPath = `${MEDIA_PREFIX}${crypto.randomUUID()}.${ext2}`;

    await tx
      .insert(saveFile)
      .values({ saveId: newSaveId, path: newPath, content: bytes, size: bytes.length, sha256: actualHash })
      .onConflictDoUpdate({
        target: [saveFile.saveId, saveFile.path],
        set: { content: bytes, size: bytes.length, sha256: actualHash },
      });

    // 同一角色同组合只能有一条 active；归档里的重复写法不丢字节，降级为 duplicate。
    const combo = `${key}|${p.outfit}|${p.expression}|${p.state}`;
    const forceDuplicate = p.status === "duplicate" || seenCombo.has(combo);
    if (!forceDuplicate) seenCombo.add(combo);
    const duplicateReason = forceDuplicate
      ? (p.duplicateReason ?? (p.status === "duplicate" ? "R17-5:same_combo" : "archive:same_combo"))
      : null;

    const [created] = await tx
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
        width: size.width,
        height: size.height,
        selected: false, // 先全 false，下面按 selected 挑一条真的选中
        source: p.source,
        status: forceDuplicate ? "duplicate" : "active",
        duplicateReason,
        duplicateOf: null,
      })
      .returning();
    if (!created) throw new Error("写入形象记录失败");
    imported += 1;
    if (p.id) sourceToNew.set(p.id, created.id);
    if (p.duplicateOf) duplicateLinks.push({ newId: created.id, sourceDuplicateOf: p.duplicateOf });
  }

  // 把 duplicate_of 从归档里的源行 id 重绑到新档行 id；绑不上保留 null 并报告。
  for (const link of duplicateLinks) {
    const mapped = sourceToNew.get(link.sourceDuplicateOf);
    if (!mapped) {
      warnings.push(`重复行 ${link.newId} 的 duplicate_of 源行 ${link.sourceDuplicateOf} 不在归档里，保留 null`);
      continue;
    }
    await tx
      .update(portrait)
      .set({ duplicateOf: mapped })
      .where(and(eq(portrait.id, link.newId), eq(portrait.saveId, newSaveId)));
  }

  // 每个角色只让一条 active 且 selected（归档里理论上已经如此，但合并写法可能破例）
  const picked = new Map<string, ArchivePortrait>();
  for (const p of archive.portraits) {
    if (!p.selected || p.status === "duplicate") continue;
    const key = bind(p);
    if (!key) continue;
    if (!picked.has(key)) picked.set(key, p);
  }
  for (const [key, p] of picked) {
    const rows = await tx
      .select({ id: portrait.id, outfit: portrait.outfit, expression: portrait.expression, state: portrait.state })
      .from(portrait)
      .where(and(
        eq(portrait.saveId, newSaveId),
        eq(portrait.characterId, key),
        eq(portrait.status, "active"),
      ));
    const hit = rows.find((r) => r.outfit === p.outfit && r.expression === p.expression && r.state === p.state);
    if (!hit) continue;
    await tx
      .update(portrait)
      .set({ selected: false })
      .where(and(eq(portrait.saveId, newSaveId), eq(portrait.characterId, key)));
    await tx.update(portrait).set({ selected: true, source: p.source }).where(eq(portrait.id, hit.id));
  }

  return { unmapped, portraits: imported, ...(warnings.length ? { warnings } : {}) };
}

/**
 * 一次性把归档导入成新档（单事务）。
 *
 * 旧调用方仍可用；新的分片 commit 直接调用 `importArchiveInTx`，把“正式建档 +
 * 媒体 + 立绘 + 完成回执”放在同一个事务里（审阅 R17-4）。
 */
export async function importArchive(
  userId: string,
  name: string,
  bytes: Buffer,
  rulesVersionOf: () => Promise<string>,
): Promise<{ id: string; name: string; turn: number; portraits: number; unmapped: ImportArchiveResult["unmapped"]; warnings?: string[] }> {
  const rulesVersionValue = await rulesVersionOf();
  const db = getDb();
  return db.transaction((tx) => importArchiveInTx(tx, userId, name, bytes, rulesVersionValue));
}

/** 在调用方事务内把归档导入成新档；不在此函数里开新连接。 */
export async function importArchiveInTx(
  tx: Tx,
  userId: string,
  name: string,
  bytes: Buffer,
  rulesVersionValue: string,
): Promise<{ id: string; name: string; turn: number; portraits: number; unmapped: ImportArchiveResult["unmapped"]; warnings?: string[] }> {
  const parsed = JSON.parse(bytes.toString("utf8")) as unknown;
  if (!isArchive(parsed)) throw new Error("不是完整归档（缺少 format 标识）");

  // 原始字节原样入库（不重新序列化，sha256 才可比）
  const worldBytes = Buffer.from(parsed.worldBytes, "base64");
  const parsedWorld = JSON.parse(worldBytes.toString("utf8")) as Record<string, unknown>;
  const turn = Number((parsedWorld as { turn?: unknown }).turn ?? 0);
  if (!Number.isFinite(turn)) throw new Error("归档里的 world 缺少 turn 字段");

  const [row] = await tx
    .insert(save)
    .values({ userId, name, rulesVersion: rulesVersionValue })
    .returning();
  if (!row) throw new Error("建档失败：save 表没有返回行");

  await writeDir(tx, row.id, { "world.json": worldBytes });
  await tx.update(save).set({ version: 1, lastKind: "import" }).where(eq(save.id, row.id));
  const result = await importArchiveMedia(tx, row.id, parsed, parsedWorld);

  return {
    id: row.id,
    name,
    turn,
    portraits: result.portraits,
    unmapped: result.unmapped,
    ...(result.warnings?.length ? { warnings: result.warnings } : {}),
  };
}

/** 归档里某个路径是不是媒体（导出/导入两边共用同一判定）。 */
export function isArchiveMedia(path: string): boolean {
  return path.startsWith(MEDIA_PREFIX);
}

/** 供测试与界面用：某存档的媒体路径列表。 */
export async function mediaPaths(saveId: string): Promise<string[]> {
  const items = await listDirPaths(getDb(), saveId);
  return items.map((i) => i.path).filter(isArchiveMedia);
}

void inArray;
