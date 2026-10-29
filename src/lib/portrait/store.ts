/**
 * 立绘存取（SPEC §3.9、R15）。
 *
 * 三条纪律：
 *
 * 1. **图片字节进 `save_file`**（与 world.json、inbox 同一个 blob 表）。
 *    这样导出/复制/撤销沿用同一套目录机制，不需要第二套文件存储，
 *    也不会出现「删了存档、图片还在」的孤儿。
 * 2. **所有查询带 `save_id` + 归属校验**（`save.user_id = 当前用户`）。
 *    图片是角色的一部分，不能靠知道路径就读到别人的。
 * 3. **比例在这里挡**：不符合 2:3 的图不进库（`isPortraitRatio`）。
 *    与其存下来再在界面上拉变形，不如在入口就说清为什么不行。
 *
 * 尺寸从 PNG/JPEG/WebP 头里读，**不解码整张图**（不引图像库）：
 * 立绘常见 1–3 MB，解码只为拿宽高不值当；而格式头里就有。
 */

import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { getDb } from "@/db";
import { portrait, save, saveFile } from "@/db/schema";
import { loadDir, sha256 } from "@/engine-client/dir";
import { readOrgExt } from "@/lib/org/schema";
import {
  isPortraitRatio,
  portraitKey,
  pickPortrait,
  type PortraitLibrary,
  type PortraitRow,
  type PortraitSize,
} from "./core";

/** 单张立绘的大小上限（字节）。超过就拒绝——立绘不是相册。 */
export const MAX_PORTRAIT_BYTES = 8 * 1024 * 1024;

/** 允许的图片格式（与 `readImageSize` 支持的三种一致）。 */
export const ALLOWED_MIME = ["image/png", "image/jpeg", "image/webp"] as const;
export type PortraitMime = (typeof ALLOWED_MIME)[number];

export class PortraitError extends Error {
  readonly code: number;
  constructor(message: string, code = 2) {
    super(message);
    this.name = "PortraitError";
    this.code = code;
  }
}

/**
 * 从图片文件头里读宽高。**不解码像素**。
 *
 * PNG：IHDR 在固定偏移（8 字节签名 + 4 长度 + 4 类型 = 16，宽高各 4 字节大端）
 * JPEG：扫 SOFn 段（`FFC0`–`FFCF`，跳过 C4/C8/CC），从段里取高宽
 * WebP：`VP8 `（有损）/`VP8L`（无损）/`VP8X`（扩展）三种子格式各不同
 *
 * 三种格式覆盖「玩家会传的上传图」的绝大多数。其它格式直接拒绝，
 * 而不是猜一个尺寸（猜错会让 2:3 校验失效）。
 */
export function readImageSize(buf: Buffer): { size: PortraitSize; mime: PortraitMime } {
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    // PNG：宽高在 IHDR（偏移 16）
    return { size: { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }, mime: "image/png" };
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    return { size: jpegSize(buf), mime: "image/jpeg" };
  }
  if (buf.length >= 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    return { size: webpSize(buf), mime: "image/webp" };
  }
  throw new PortraitError("只支持 PNG / JPEG / WebP 三种格式（其它格式读不到宽高，无法校验 2:3）");
}

function jpegSize(buf: Buffer): PortraitSize {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = buf[i + 1]!;
    // 单独的 FF / 填充
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    const len = buf.readUInt16BE(i + 2);
    // SOF0–SOF15，排除 DHT(C4)、JPG(C8)、DAC(CC)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  throw new PortraitError("JPEG 里找不到 SOF 段，读不到宽高");
}

function webpSize(buf: Buffer): PortraitSize {
  const chunk = buf.toString("ascii", 12, 16);
  if (chunk === "VP8 ") {
    // 有损：帧头在偏移 26，宽高各 2 字节（低 14 位有效）
    return {
      width: buf.readUInt16LE(26) & 0x3fff,
      height: buf.readUInt16LE(28) & 0x3fff,
    };
  }
  if (chunk === "VP8L") {
    // 无损：14 位宽 + 14 位高，从偏移 21 起压在一个 32 位小端里
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8X") {
    // 扩展：24 位宽高（各减 1），偏移 24 起
    const w = (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16)) + 1;
    const h = (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16)) + 1;
    return { width: w, height: h };
  }
  throw new PortraitError(`WebP 子格式「${chunk}」不支持`);
}

/** 归属校验：这份存档属于这个用户吗。 */
export async function assertSaveOwner(saveId: string, userId: string): Promise<void> {
  const db = getDb();
  const [row] = await db
    .select({ id: save.id })
    .from(save)
    .where(and(eq(save.id, saveId), eq(save.userId, userId)))
    .limit(1);
  if (!row) throw new PortraitError("存档不存在", 404);
}

/**
 * 把「稳定 ID 或引擎姓名」规范成一个键（真事故的修法）。
 *
 * 起因：上传时前端传的是引擎姓名「苏婉诗」，人物详情里查的却是稳定 ID
 * `c_ce6dd3c0…`。两边都能查到「苏婉诗这个人」，但立绘行只写了一边，
 * 于是**传上去了却显示不出来**——占位符一直在，而数据库里明明有图。
 *
 * 规则：
 * - 启用 `org_ext` 的存档：**统一用稳定 ID**（改名、调职都不影响）；
 * - 旧档没有扩展：用引擎姓名（没有稳定 ID 可用）；
 * - 传进来的既不是 ID 也不是名册姓名：原样返回，由上层报「没有这个人」。
 *
 * 返回 `{ key, alias }`：`alias` 是另一种写法，读取时两种都要匹配——
 * 已经写在库里的旧行不会被这次修正弄丢。
 */
export async function resolveCharacterKey(
  saveId: string,
  input: string,
): Promise<{ key: string; aliases: string[] }> {
  const raw = (input ?? "").trim();
  if (!raw) return { key: raw, aliases: [] };

  const dir = await loadDir(getDb(), saveId);
  const rawWorld = dir["world.json"];
  if (!rawWorld) return { key: raw, aliases: [] };
  const world = JSON.parse(rawWorld.toString("utf8")) as Record<string, any>;
  const ext = readOrgExt(world);
  if (!ext) return { key: raw, aliases: [] }; // 旧档：只能用姓名

  const byId = ext.characters.find((c) => c.id === raw);
  if (byId) return { key: byId.id, aliases: [byId.engineName] };
  const byName = ext.characters.find((c) => c.engineName === raw);
  if (byName) return { key: byName.id, aliases: [byName.engineName] };
  return { key: raw, aliases: [] };
}

function toRow(r: typeof portrait.$inferSelect): PortraitRow {
  return {
    id: r.id,
    saveId: r.saveId,
    characterKey: r.characterKey,
    outfit: r.outfit,
    expression: r.expression,
    state: r.state,
    path: r.path,
    width: r.width,
    height: r.height,
    selected: r.selected,
    source: (r.source as PortraitRow["source"]) ?? "upload",
    createdAt: r.createdAt.toISOString(),
  };
}

/** 某存档的全部形象（给界面分组用）。 */
export async function listPortraits(saveId: string, userId: string): Promise<PortraitRow[]> {
  await assertSaveOwner(saveId, userId);
  const db = getDb();
  const rows = await db
    .select()
    .from(portrait)
    .where(eq(portrait.saveId, saveId))
    .orderBy(asc(portrait.characterKey), asc(portrait.outfit), asc(portrait.expression));
  return rows.map(toRow);
}

/**
 * 某个人的形象库。
 *
 * **两种键都匹配**：库里可能既有按稳定 ID 存的，也有按引擎姓名存的（见
 * `resolveCharacterKey` 的说明）。只认一种就会出现「传上去了却显示不出来」。
 */
export async function loadPortraitLibrary(
  saveId: string,
  userId: string,
  characterKey: string,
): Promise<PortraitLibrary> {
  const all = await listPortraits(saveId, userId);
  const { key, aliases } = await resolveCharacterKey(saveId, characterKey);
  const keys = new Set([key, ...aliases, characterKey]);
  const mine = all.filter((r) => keys.has(r.characterKey));
  const usable = mine.filter((r) => isPortraitRatio(r));
  const current = pickPortrait(mine);
  if (current) return { characterKey: key, current, all: usable };
  const reason = mine.length === 0
    ? "这个人还没有形象，显示姓名占位"
    : usable.length === 0
      ? "已有图尺寸不符合 2:3，已挡住不显示（避免拉变形）"
      : "还没有选中任何一套形象，显示姓名占位";
  return { characterKey: key, current: null, all: usable, missingReason: reason };
}

export interface UploadPortraitInput {
  saveId: string;
  userId: string;
  characterKey: string;
  /** 原始字节 */
  bytes: Buffer;
  outfit?: string;
  expression?: string;
  state?: string;
  /** 传了就设为当前形象 */
  select?: boolean;
}

/**
 * 上传一套形象。
 *
 * 「同一角色同一服装×表情×状态只能一张」由数据库唯一约束兜底；这里先查一次
 * 给出人话错误（否则玩家会看到一条 PostgreSQL 约束名）。
 *
 * `select: true` 时把同角色其它行的 `selected` 清掉——**同一时刻只能选一套**。
 */
export async function uploadPortrait(input: UploadPortraitInput): Promise<PortraitRow> {
  await assertSaveOwner(input.saveId, input.userId);
  if (!input.characterKey.trim()) throw new PortraitError("须给人物（稳定 ID 或姓名）");

  // 统一存**稳定 ID**（启用扩展的存档）：上传时传姓名、详情页查 ID，
  // 不规范化就会出现「传上去了却显示不出来」——这已经真实发生过一次。
  const { key: characterKey } = await resolveCharacterKey(input.saveId, input.characterKey);

  if (input.bytes.length === 0) throw new PortraitError("图片是空的");
  if (input.bytes.length > MAX_PORTRAIT_BYTES) {
    throw new PortraitError(`图片太大（${(input.bytes.length / 1024 / 1024).toFixed(1)} MB，上限 ${MAX_PORTRAIT_BYTES / 1024 / 1024} MB)`);
  }

  const { size, mime } = readImageSize(input.bytes);
  if (!isPortraitRatio(size)) {
    throw new PortraitError(
      `立绘比例须为宽:高 = 2:3（当前 ${size.width}×${size.height}）。`
      + "横图或方图裁成 2:3 会切掉人物，请先按比例出图再上传。",
    );
  }

  const outfit = (input.outfit ?? "常态").trim() || "常态";
  const expression = (input.expression ?? "平静").trim() || "平静";
  const state = (input.state ?? "常态").trim() || "常态";

  const db = getDb();
  const [dupe] = await db
    .select({ id: portrait.id })
    .from(portrait)
    .where(and(
      eq(portrait.saveId, input.saveId),
      eq(portrait.characterKey, characterKey),
      eq(portrait.outfit, outfit),
      eq(portrait.expression, expression),
      eq(portrait.state, state),
    ))
    .limit(1);
  if (dupe) {
    throw new PortraitError(
      `这个人物已经有「${portraitKey({ outfit, expression, state })}」这套形象了；`
      + "同一组合只能一张（否则分不清哪张是哪张）。要替换请先删掉旧的。",
    );
  }

  const [row] = await db
    .insert(portrait)
    .values({
      saveId: input.saveId,
      characterKey,
      outfit,
      expression,
      state,
      // 路径先用占位（下面拿到 id 后回填），保证路径稳定且与 id 一致
      path: "pending",
      width: size.width,
      height: size.height,
      selected: false,
      source: "upload",
    })
    .returning();
  if (!row) throw new PortraitError("写入形象记录失败", 1);

  const ext = mime === "image/png" ? "png" : mime === "image/jpeg" ? "jpg" : "webp";
  const filePath = `portraits/${row.id}.${ext}`;

  await db.transaction(async (tx) => {
    // 图片字节进 blob 表（与 world.json 同一套机制，导出/撤销才带得走）
    await tx
      .insert(saveFile)
      .values({
        saveId: input.saveId,
        path: filePath,
        content: input.bytes,
        size: input.bytes.length,
        sha256: sha256(input.bytes),
      })
      .onConflictDoUpdate({
        target: [saveFile.saveId, saveFile.path],
        set: { content: input.bytes, size: input.bytes.length, sha256: sha256(input.bytes), updatedAt: sql`now()` },
      });
    await tx
      .update(portrait)
      .set({ path: filePath, updatedAt: sql`now()` })
      .where(and(eq(portrait.id, row.id), eq(portrait.saveId, input.saveId)));
    if (input.select !== false) {
      await selectPortraitTx(tx, input.saveId, characterKey, row.id, "upload");
    }
  });

  const [saved] = await db.select().from(portrait).where(eq(portrait.id, row.id)).limit(1);
  return toRow(saved!);
}

/** 同角色只留一条 selected。 */
async function selectPortraitTx(
  tx: Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0],
  saveId: string,
  characterKey: string,
  portraitId: string,
  source: PortraitRow["source"],
): Promise<void> {
  await tx
    .update(portrait)
    .set({ selected: false, updatedAt: sql`now()` })
    .where(and(eq(portrait.saveId, saveId), eq(portrait.characterKey, characterKey)));
  await tx
    .update(portrait)
    .set({ selected: true, source, updatedAt: sql`now()` })
    .where(and(eq(portrait.id, portraitId), eq(portrait.saveId, saveId)));
}

/**
 * 手动切换当前形象。`source: "manual"` —— **优先于 AI 选择**（SPEC §3.9）。
 *
 * 尺寸不合规的图不允许被选中：选中了也显示不出来，不如当场拒绝。
 */
export async function selectPortrait(
  saveId: string,
  userId: string,
  characterKey: string,
  portraitId: string,
): Promise<PortraitLibrary> {
  await assertSaveOwner(saveId, userId);
  // 键可能是姓名或稳定 ID，先规范化，否则「清掉同角色其它 selected」会漏掉另一种写法的行
  const { key, aliases } = await resolveCharacterKey(saveId, characterKey);
  const keys = new Set([key, ...aliases, characterKey]);
  const db = getDb();
  const [row] = await db
    .select()
    .from(portrait)
    .where(and(
      eq(portrait.id, portraitId),
      eq(portrait.saveId, saveId),
      inArray(portrait.characterKey, [...keys]),
    ))
    .limit(1);
  if (!row) throw new PortraitError("这套形象不存在", 404);
  if (!isPortraitRatio({ width: row.width, height: row.height })) {
    throw new PortraitError("这套形象尺寸不符合 2:3，不能作为当前形象");
  }
  // 以这一行自己的 key 为准去清同组，避免把别的写法留下未取消的 selected
  await db.transaction((tx) => selectPortraitTx(tx, saveId, row.characterKey, portraitId, "manual"));
  return loadPortraitLibrary(saveId, userId, characterKey);
}

/** 删除一套形象（连同 blob）。删的是当前形象时，不自动改选别的——留给界面显示占位。 */
export async function deletePortrait(
  saveId: string,
  userId: string,
  portraitId: string,
): Promise<{ deleted: boolean }> {
  await assertSaveOwner(saveId, userId);
  const db = getDb();
  const [row] = await db
    .select()
    .from(portrait)
    .where(and(eq(portrait.id, portraitId), eq(portrait.saveId, saveId)))
    .limit(1);
  if (!row) throw new PortraitError("这套形象不存在", 404);
  await db.transaction(async (tx) => {
    await tx.delete(saveFile).where(and(eq(saveFile.saveId, saveId), eq(saveFile.path, row.path)));
    await tx.delete(portrait).where(eq(portrait.id, portraitId));
  });
  return { deleted: true };
}

/**
 * AI 建议切换（§3.9「AI 可建议／选择该角色图库中已有的形象」）。
 *
 * 两条纪律：
 * 1. **只从已有图库里选**，不会凭空造图；找不到就返回 `switched: false` + 原因。
 * 2. **手动选择优先**：若当前是 `manual`，AI 不覆盖（返回 `blockedByManual`）。
 *    这挡住的是「先前发起、晚到的 AI 切换」——它可能晚于玩家的手动操作到达。
 */
export async function suggestPortraitSwitch(
  saveId: string,
  userId: string,
  characterKey: string,
  want: { outfit?: string; expression?: string; state?: string },
): Promise<{ switched: boolean; reason?: string; library: PortraitLibrary }> {
  const library = await loadPortraitLibrary(saveId, userId, characterKey);
  if (library.current?.source === "manual") {
    return {
      switched: false,
      reason: "当前形象是玩家手动选的，AI 不覆盖（SPEC §3.9）",
      library,
    };
  }
  const match = library.all.find((r) =>
    (want.outfit === undefined || r.outfit === want.outfit)
    && (want.expression === undefined || r.expression === want.expression)
    && (want.state === undefined || r.state === want.state));
  if (!match) {
    return {
      switched: false,
      reason: "图库里没有符合这个情景的形象，保留当前图（不假称已换装）",
      library,
    };
  }
  const db = getDb();
  // 用匹配到的那一行自己的 key 清同组（可能是姓名写法，也可能是稳定 ID 写法）
  await db.transaction((tx) => selectPortraitTx(tx, saveId, match.characterKey, match.id, "ai"));
  return { switched: true, library: await loadPortraitLibrary(saveId, userId, characterKey) };
}

/** 读一套形象的字节（走归属校验；给图片路由用）。 */
export async function readPortraitBytes(
  saveId: string,
  userId: string,
  portraitId: string,
): Promise<{ bytes: Buffer; row: PortraitRow }> {
  await assertSaveOwner(saveId, userId);
  const db = getDb();
  const [row] = await db
    .select()
    .from(portrait)
    .where(and(eq(portrait.id, portraitId), eq(portrait.saveId, saveId)))
    .limit(1);
  if (!row) throw new PortraitError("这套形象不存在", 404);
  const [file] = await db
    .select()
    .from(saveFile)
    .where(and(eq(saveFile.saveId, saveId), eq(saveFile.path, row.path)))
    .limit(1);
  if (!file) throw new PortraitError("形象记录在，但图片文件丢了", 404);
  return { bytes: Buffer.from(file.content), row: toRow(row) };
}
