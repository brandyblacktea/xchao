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

import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";

import { getDb } from "@/db";
import { portrait, save, saveFile } from "@/db/schema";
import { loadFiles, sha256 } from "@/engine-client/dir";
import { readOrgExt } from "@/lib/org/schema";
import {
  isPortraitRatio,
  portraitKey,
  pickPortrait,
  type PortraitLibrary,
  type PortraitRow,
  type PortraitSize,
} from "./core";

/**
 * 单张立绘的大小上限。
 *
 * **为什么是 3 MB 而不是 8 MB**（审阅 F2）：Vercel Functions 的请求体上限是 4.5 MB，
 * 而上传走 multipart（base64 之前就已经是原字节），再加 multipart 边界与表单字段，
 * 8 MB 的单图在**真实平台上根本进不来**——本地能收只是因为没有那层限制。
 *
 * 3 MB 留足了 4.5 MB 的余量，也够一张 1200×1800 的高质量立绘（WebP 通常几百 KB，
 * PNG 在 1–2 MB）。超过就要求先压缩，而不是收下来之后再出问题。
 */
export const MAX_PORTRAIT_BYTES = 3 * 1024 * 1024;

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
 * 返回的 `key` 就是 **`portrait.character_id`**（唯一性以它为准），
 * `aliases` 是同一人物的其它写法，读取时都要匹配——已经写在库里的旧行不会丢。
 *
 * **注意不能在事务里调用它**：它读 `save_file` 用的是 `getDb()` 的连接。
 * PGlite 是单连接，事务内再开一条查询会互相等待（实测 10 秒超时）。
 * 所以调用方要先解析、再开事务，并把解析结果带进去。
 */
export async function resolveCharacterKey(
  saveId: string,
  input: string,
  world?: Record<string, any> | null,
): Promise<{ key: string; aliases: string[] }> {
  const raw = (input ?? "").trim();
  if (!raw) return { key: raw, aliases: [] };

  // 调用方已经读过 world 时直接用，省一次目录读取（也是为了不在事务里开新连接）
  let ext = world ? readOrgExt(world) : null;
  if (!world) {
    const dir = await loadFiles(getDb(), saveId, ["world.json"]);
    const rawWorld = dir["world.json"];
    if (!rawWorld) return { key: raw, aliases: [] };
    ext = readOrgExt(JSON.parse(rawWorld.toString("utf8")) as Record<string, any>);
  }
  if (!ext) return { key: raw, aliases: [] }; // 旧档：只能用姓名

  const byId = ext.characters.find((c) => c.id === raw);
  if (byId) return { key: byId.id, aliases: [byId.engineName] };
  const byName = ext.characters.find((c) => c.engineName === raw);
  if (byName) return { key: byName.id, aliases: [byName.engineName] };
  return { key: raw, aliases: [] };
}

/**
 * 从一份已解析的 world 里建「任意写法 → 规范化身份」的映射（纯函数）。
 *
 * 迁移回填与导入重绑都用它，保证**同一套规则**：库里已经写进去的
 * `character_key` 不会因为两处各写一份判断而分叉。
 */
export function identityResolver(world: Record<string, unknown> | null | undefined): (raw: string) => string {
  const ext = world ? readOrgExt(world) : null;
  if (!ext) return (raw: string) => (raw ?? "").trim();
  const byId = new Map<string, string>();
  for (const c of ext.characters) {
    byId.set(c.id, c.id);
    byId.set(c.engineName, c.id);
  }
  return (raw: string) => byId.get((raw ?? "").trim()) ?? (raw ?? "").trim();
}

function toRow(r: typeof portrait.$inferSelect): PortraitRow {
  return {
    id: r.id,
    saveId: r.saveId,
    characterId: r.characterId,
    characterKey: r.characterKey,
    outfit: r.outfit,
    expression: r.expression,
    state: r.state,
    path: r.path,
    width: r.width,
    height: r.height,
    selected: r.selected,
    source: (r.source as PortraitRow["source"]) ?? "upload",
    status: (r.status as PortraitRow["status"]) ?? "active",
    duplicateOf: r.duplicateOf,
    duplicateReason: r.duplicateReason,
    createdAt: r.createdAt.toISOString(),
  };
}

/**
 * 某存档的形象（给界面分组用）。
 *
 * 默认只返回 `active`：迁移 0008 保留下来的历史重复行不应混进玩家图库。
 * 审阅/审计需要看重复行时显式传 `includeDuplicates: true`（只读，不参与选择）。
 */
export async function listPortraits(
  saveId: string,
  userId: string,
  options: { includeDuplicates?: boolean } = {},
): Promise<PortraitRow[]> {
  await assertSaveOwner(saveId, userId);
  const db = getDb();
  const where = options.includeDuplicates
    ? eq(portrait.saveId, saveId)
    : and(eq(portrait.saveId, saveId), eq(portrait.status, "active"));
  const rows = await db
    .select()
    .from(portrait)
    .where(where)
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

  // 统一存**规范化身份**（启用扩展的存档用稳定 ID）：上传时传姓名、详情页查 ID，
  // 不规范化就会出现「传上去了却显示不出来」——这已经真实发生过一次。
  const { key: characterId } = await resolveCharacterKey(input.saveId, input.characterKey);

  if (input.bytes.length === 0) throw new PortraitError("图片是空的");
  if (input.bytes.length > MAX_PORTRAIT_BYTES) {
    throw new PortraitError(`图片太大（${(input.bytes.length / 1024 / 1024).toFixed(1)} MB，上限 ${MAX_PORTRAIT_BYTES / 1024 / 1024} MB）`);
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
  const ext = mime === "image/png" ? "png" : mime === "image/jpeg" ? "jpg" : "webp";
  const db = getDb();
  // 先算出这个人的全部写法（姓名 + 稳定 ID + 库里历史写法），供事务内归一与清组
  const keySet = await portraitKeySet(input.saveId, characterId);

  /**
   * **组合唯一性检查与写入在同一个事务里**（审阅 R17-2）。
   *
   * 为什么先占位再回填：媒体路径要用行 id，而路径又必须在插入时就给出。
   * 占位行在事务内创建，事务失败则整行回滚——不会留下 `path='pending'` 的残骸。
   *
   * 并发下有两道闸：
   * 1. 唯一约束 `(save_id, character_id, outfit, expression, state)`：两个人同时传
   *    同一组合，第二个会被数据库直接挡住（不是「先查后写」的窗口）；
   * 2. 同人物的形象行 `FOR UPDATE`：让同一人物的上传串行，避免 selected 互相踩。
   */
  const row = await db.transaction(async (tx) => {
    // 先锁这个人的现有形象行（PGlite/Postgres 都生效；没有行时靠唯一约束兜底）
    await tx
      .select({ id: portrait.id })
      .from(portrait)
      .where(and(
        eq(portrait.saveId, input.saveId),
        inArray(portrait.characterId, keySet.keys),
        eq(portrait.status, "active"),
      ))
      .for("update");

    /**
     * **就地归一历史写法**（审阅 R17-2 的关键一步）。
     *
     * 库里可能还有「姓名写法」的行（`character_id = '苏婉诗'`，组织扩展启用前写入的）。
     * 只把新行写成稳定 ID，两条行的 `character_id` 就不同——唯一约束看不见冲突，
     * 同一「服装×表情×状态」于是能存两张。所以每次写之前先把同一个人的历史写法
     * 统一到 `stableKey`，让唯一约束真正覆盖到它们。
     *
     * 归一本身可能撞唯一约束（历史数据里已经有两张重复），那种情况由下面的 catch
     * 翻成「这个组合已经有了」，玩家知道要删旧的——而不是静默留下两份。
     */
    await tx
      .update(portrait)
      .set({ characterId: keySet.stableKey, updatedAt: sql`now()` })
      .where(and(
        eq(portrait.saveId, input.saveId),
        inArray(portrait.characterId, keySet.keys),
        ne(portrait.characterId, keySet.stableKey),
      ));

    const [dupe] = await tx
      .select({ id: portrait.id })
      .from(portrait)
      .where(and(
        eq(portrait.saveId, input.saveId),
        eq(portrait.characterId, characterId),
        eq(portrait.status, "active"),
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

    const [created] = await tx
      .insert(portrait)
      .values({
        saveId: input.saveId,
        characterId: keySet.stableKey,
        // 原始写法留痕：日后排查「这行当初是姓名还是 ID 写的」用得上
        characterKey: input.characterKey.trim(),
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
    if (!created) throw new PortraitError("写入形象记录失败", 1);

    const filePath = `portraits/${created.id}.${ext}`;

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
      .where(and(eq(portrait.id, created.id), eq(portrait.saveId, input.saveId)));
    if (input.select !== false) {
      await selectPortraitTx(tx, input.saveId, keySet.stableKey, created.id, "upload");
    }
    return created;
  }).catch((err: unknown) => {
    // 数据库唯一约束是最后一道：把它翻成人话，别让玩家看到约束名
    const msg = err instanceof Error ? err.message : String(err);
    if (/portrait_save_character_combo_active_key|portrait_save_character_combo_key|duplicate key/i.test(msg)) {
      throw new PortraitError(
        `这个人物已经有「${portraitKey({ outfit, expression, state })}」这套形象了；`
        + "同一组合只能一张（并发下也只有一个能成功）。",
      );
    }
    throw err;
  });

  const [saved] = await db.select().from(portrait).where(eq(portrait.id, row.id)).limit(1);
  return toRow(saved!);
}

/**
 * 同一人物只留一条 selected。
 *
 * **按这个人的全部别名清**（审阅 F6）：同一人物可能同时存在「姓名写法」的旧行
 * （组织扩展启用前上传）与「稳定 ID 写法」的新行。只按目标行自己的 key 清，
 * 两种写法就会各留一条 `selected=true`，而 `pickPortrait` 依列表顺序取，
 * 于是「玩家选的」和「大图显示的」可能不是同一张。
 *
 * @param keys 该人物的全部写法（稳定 ID + 引擎姓名 + 调用方原样传入的串）
 */
async function selectPortraitTx(
  tx: Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0],
  saveId: string,
  characterId: string,
  portraitId: string,
  source: PortraitRow["source"],
): Promise<void> {
  // 按**规范化身份**清，所以「姓名旧行 + 稳定 ID 新行」不会各留一条 selected
  await tx
    .update(portrait)
    .set({ selected: false, updatedAt: sql`now()` })
    .where(and(eq(portrait.saveId, saveId), eq(portrait.characterId, characterId)));
  await tx
    .update(portrait)
    .set({ selected: true, source, updatedAt: sql`now()` })
    .where(and(eq(portrait.id, portraitId), eq(portrait.saveId, saveId)));
}

/**
 * 该人物的**全部写法**（稳定 ID + 引擎姓名 + 库里历史遗留的写法）。
 *
 * 为什么要扫库：库里的旧行可能用的是启用扩展前的姓名写法。只按「当前解析出来的
 * 两种」清，会漏掉库里的第三种历史写法，于是同一人物留下两条 `selected=true`，
 * 而 `pickPortrait` 依列表顺序取——玩家选的与大图显示的可能不是同一张（审阅 F6）。
 *
 * **必须在开事务之前调用**：它要读 `save_file` 与 `portrait` 表。PGlite 是单连接，
 * 事务内再开新查询会互相等待（实测 10 秒超时）。解析结果由调用方带进事务。
 */
export async function portraitKeySet(
  saveId: string,
  characterKey: string,
): Promise<{ stableKey: string; keys: string[] }> {
  const dir = await loadFiles(getDb(), saveId, ["world.json"]);
  const rawWorld = dir["world.json"];
  const world = rawWorld ? (JSON.parse(rawWorld.toString("utf8")) as Record<string, any>) : null;
  const ext = world ? readOrgExt(world) : null;

  const raw = (characterKey ?? "").trim();
  let stableKey = raw;
  const keys = new Set<string>([raw]);

  if (ext) {
    const byId = ext.characters.find((c) => c.id === raw);
    const byName = ext.characters.find((c) => c.engineName === raw);
    const hit = byId ?? byName;
    if (hit) {
      stableKey = hit.id;
      keys.add(hit.id);
      keys.add(hit.engineName);
    }
  }

  // 库里已有的写法：能归到同一个人的也一并纳入
  const db = getDb();
  const rows = await db.select({ k: portrait.characterKey }).from(portrait).where(eq(portrait.saveId, saveId));
  for (const r of rows) {
    if (keys.has(r.k)) continue;
    if (!ext) continue; // 旧档：写法就是姓名，已包含
    const ch = ext.characters.find((c) => c.id === r.k || c.engineName === r.k);
    if (ch && ch.id === stableKey) keys.add(r.k);
  }

  return { stableKey, keys: [...keys] };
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
  // 键可能是姓名或稳定 ID；清同组时要覆盖**这个人的全部写法**（审阅 F6）。
  // 解析必须在开事务之前（事务内不能再开新连接）。
  const keySet = await portraitKeySet(saveId, characterKey);
  const db = getDb();

  // 整个「查 → 验 → 写」放进一个事务，并先对同人物的行加锁。
  // 不加锁的话，AI 的晚到建议可能在这中间读到旧状态并覆盖（审阅 F5）。
  const outcome = await db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(portrait)
      .where(and(
        eq(portrait.saveId, saveId),
        eq(portrait.characterId, keySet.stableKey),
        eq(portrait.status, "active"),
      ))
      .for("update");
    const row = rows.find((r) => r.id === portraitId);
    if (!row) return { error: "这套形象不存在", code: 404 } as const;
    if (!isPortraitRatio({ width: row.width, height: row.height })) {
      return { error: "这套形象尺寸不符合 2:3，不能作为当前形象", code: 2 } as const;
    }
    await selectPortraitTx(tx, saveId, keySet.stableKey, portraitId, "manual");
    return { ok: true } as const;
  });

  if (outcome.ok !== true) {
    throw new PortraitError(outcome.error ?? "切换失败", outcome.code ?? 2);
  }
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
 * 2. **手动选择优先**，且**判断与写入必须在同一个受锁边界内**（审阅 F5）。
 *
 * 为什么第 2 条要「同一边界」：原先在事务外读 `current.source`，到更新时不重验。
 * 竞争窗口是这样的——
 *
 *   1. 玩家的手动选择事务已写入但**尚未提交**；
 *   2. AI 读到旧状态（`upload`），通过「不是 manual」的检查，进入自己的选择事务；
 *   3. 手动提交；
 *   4. AI 随后提交 → 覆盖掉玩家的选择。
 *
 * 现在把「读当前状态 → 判手动优先 → 选目标 → 写」全放进一个事务，并且先对
 * 同人物的行加行锁（`FOR UPDATE`）。这样 AI 的那一步会**等**手动事务提交，
 * 提交后再读就是 `manual`，于是按规则让路——而不是把玩家的选择盖掉。
 */
export async function suggestPortraitSwitch(
  saveId: string,
  userId: string,
  characterKey: string,
  want: { outfit?: string; expression?: string; state?: string },
): Promise<{ switched: boolean; reason?: string; library: PortraitLibrary }> {
  await assertSaveOwner(saveId, userId);
  // 解析在事务之前（事务内不能再开新连接）
  const keySet = await portraitKeySet(saveId, characterKey);
  const db = getDb();

  const decision = await db.transaction(async (tx) => {
    // 行锁：同人物的形象行全部锁住，等并发的手动选择提交后再继续
    const rows = await tx
      .select()
      .from(portrait)
      .where(and(
        eq(portrait.saveId, saveId),
        eq(portrait.characterId, keySet.stableKey),
        eq(portrait.status, "active"),
      ))
      .for("update");

    const mine = rows.map(toRow);
    const current = pickPortrait(mine);
    if (current?.source === "manual") {
      return { switched: false as const, reason: "当前形象是玩家手动选的，AI 不覆盖（SPEC §3.9）" };
    }
    const match = mine.find((r) =>
      isPortraitRatio(r)
      && (want.outfit === undefined || r.outfit === want.outfit)
      && (want.expression === undefined || r.expression === want.expression)
      && (want.state === undefined || r.state === want.state));
    if (!match) {
      return { switched: false as const, reason: "图库里没有符合这个情景的形象，保留当前图（不假称已换装）" };
    }
    await selectPortraitTx(tx, saveId, keySet.stableKey, match.id, "ai");
    return { switched: true as const };
  });

  return {
    switched: decision.switched,
    ...(decision.reason ? { reason: decision.reason } : {}),
    library: await loadPortraitLibrary(saveId, userId, characterKey),
  };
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
