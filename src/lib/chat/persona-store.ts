/**
 * 角色人设的读取与写入（SPEC §4.9「角色人设可改」）。
 *
 * 数据形态：`npc_card` 每行是一张角色卡，`save_id` 为空 = 全局默认卡；
 * 本存档有卡就覆盖全局卡。单聊与会议都通过 `loadNpcPersona` 读同一份，
 * 所以编辑这里写下的值从下一句对话起同时生效。
 *
 * 纪律：
 * - **所有查询都带 `save_id` 与当前用户**：路由先用 `resolvePersonaTarget` 校验存档归属，
 *   跨用户/跨存档一律 404；
 * - 首次编辑从全局卡复制一份，只写本存档卡，**全局卡不动**；
 * - `expectedUpdatedAt` 乐观并发：与当前生效卡（本存档卡，没有则全局卡）的更新时间不符
 *   返回 409；并发首次插入由唯一约束兜底同样 409；
 * - 不写 `save`、不写 `world`、不写会话/消息、不推进回合、不调模型。
 */

import { and, eq, isNull, sql } from "drizzle-orm";

import { getDb, type Db } from "@/db";
import { npcCard, save, saveFile } from "@/db/schema";
import { readOrgExt } from "@/lib/org/schema";

import {
  EMPTY_PERSONA,
  normalizeExamples,
  normalizePersonaText,
  parseExamples,
  validatePersonaValues,
  type PersonaValues,
} from "./persona-fields";

/** 人设相关的业务错误；路由按 `status` 转成失败信封。 */
export class PersonaError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly status: number,
  ) {
    super(message);
    this.name = "PersonaError";
  }
}

export class PersonaNotFoundError extends PersonaError {
  constructor(message = "找不到该人物或存档") {
    super(message, 1, 404);
    this.name = "PersonaNotFoundError";
  }
}

export class PersonaValidationError extends PersonaError {
  constructor(message: string) {
    super(message, 2, 400);
    this.name = "PersonaValidationError";
  }
}

export class PersonaConflictError extends PersonaError {
  constructor(message = "人设已被修改，请重新读取后再保存") {
    super(message, 409, 409);
    this.name = "PersonaConflictError";
  }
}

/** 一次读取的结果：生效值 + 是否已自定义 + 并发用时间戳 + 全局默认值。 */
export interface PersonaSnapshot {
  values: PersonaValues;
  /** 本存档是否有自己的卡 */
  customized: boolean;
  /** 生效卡的更新时间（ISO）；没有任何卡时为 null */
  updatedAt: string | null;
  /** 全局默认卡的五个字段（没有全局卡时为空值） */
  defaults: PersonaValues;
}

/** 解析后的目标人物：用于读写角色卡，`stableId` 仅状态存档有。 */
export interface PersonaTarget {
  name: string;
  stableId: string | null;
}

type CardRow = typeof npcCard.$inferSelect;

function toValues(card: CardRow | null | undefined): PersonaValues {
  if (!card) return { ...EMPTY_PERSONA };
  return {
    persona: card.persona ?? null,
    conduct: card.conduct ?? null,
    voice: card.voice ?? null,
    selfRef: card.selfRef ?? null,
    examples: parseExamples(card.examples),
    scale: card.scale ?? null,
    scaleNote: card.scaleNote ?? null,
  };
}

function isoOrNull(value: Date | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function snapshotFrom(saveCard: CardRow | undefined, globalCard: CardRow | undefined): PersonaSnapshot {
  const effective = saveCard ?? globalCard;
  return {
    values: toValues(effective),
    customized: Boolean(saveCard),
    updatedAt: isoOrNull(effective?.updatedAt),
    defaults: toValues(globalCard),
  };
}

/** 从 Drizzle / PG 异常链里取 SQLSTATE（用于唯一约束冲突 23505 的兜底判断）。 */
function pgErrorCode(err: unknown): string | undefined {
  let cur: unknown = err;
  for (let depth = 0; depth < 5 && cur && typeof cur === "object"; depth += 1) {
    if ("code" in cur && typeof (cur as { code?: unknown }).code === "string") {
      return (cur as { code: string }).code;
    }
    cur = "cause" in cur ? (cur as { cause?: unknown }).cause : undefined;
  }
  return undefined;
}

/**
 * 解析路径里的 `characterId`（稳定人物 ID 或旧姓名）到角色卡用的姓名。
 *
 * 返回 null = 存档不属于当前用户、没有 world.json、或人物不存在（调用方一律 404，
 * 不泄露「这个存档存在但不属于你」）。旧档没有名册时，姓名来自引擎默认名册，
 * 这里以传入姓名作为卡键（不猜身份、不改档）。
 */
/**
 * 公共前置：核验存档归属（save.id + userId）与 world.json 有效性。
 *
 * 手动编辑与生成共用这一段；手动的旧档语义、生成的严格名单各自在后面处理，
 * 不放一个「strict 默认 false」的宽松布尔参数让新入口误用。
 */
export async function loadPersonaWorldContext(
  saveId: string,
  userId: string,
  db: Db = getDb(),
): Promise<Record<string, unknown> | null> {
  const [owned] = await db
    .select({ id: save.id })
    .from(save)
    .where(and(eq(save.id, saveId), eq(save.userId, userId)))
    .limit(1);
  if (!owned) return null;

  const [file] = await db
    .select({ content: saveFile.content })
    .from(saveFile)
    .where(and(eq(saveFile.saveId, saveId), eq(saveFile.path, "world.json")))
    .limit(1);
  if (!file) return null;

  try {
    return JSON.parse(Buffer.from(file.content).toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * **手动编辑**的人设目标解析（GET/PUT/DELETE 共用）。
 *
 * 语义与 master 保持一致（第三轮审阅 R1）：
 * - 有 org_ext：只认 ext.characters（稳定 ID 或 engineName）；
 * - 有显式 roster：只认 roster 姓名，不额外接受 roster_gone；
 * - 旧档既无 org_ext 也无 roster：接受合法长度的姓名（master 原有行为），
 *   **不依赖引擎在线**——手动读/存/恢复不能因元数据故障而不可用。
 *
 * 只有生成入口另走 `resolvePersonaTargetForGeneration` 的严格名单校验。
 */
export async function resolvePersonaTarget(
  saveId: string,
  userId: string,
  key: string,
  db: Db = getDb(),
): Promise<PersonaTarget | null> {
  const raw = typeof key === "string" ? key.trim() : "";
  if (raw.length === 0 || raw.length > 120) return null;

  const world = await loadPersonaWorldContext(saveId, userId, db);
  if (!world) return null;

  const ext = readOrgExt(world);
  if (ext) {
    const hit = ext.characters.find((character) => character.id === raw || character.engineName === raw);
    return hit ? { name: hit.engineName, stableId: hit.id } : null;
  }

  const roster = world["roster"];
  if (Array.isArray(roster)) {
    const hit = roster.find((row): boolean => {
      if (!row || typeof row !== "object") return false;
      return (row as { name?: unknown }).name === raw;
    });
    return hit ? { name: raw, stableId: null } : null;
  }

  // 旧档无名册：master 原有合法姓名行为；这是档内编辑契约，不是跨租户授权。
  return { name: raw, stableId: null };
}

/** 读取当前生效的人设（本存档卡优先，其次全局卡）。 */
export async function loadPersonaSnapshot(
  saveId: string,
  name: string,
  db: Db = getDb(),
): Promise<PersonaSnapshot> {
  const [saveCard] = await db
    .select()
    .from(npcCard)
    .where(and(eq(npcCard.saveId, saveId), eq(npcCard.name, name)))
    .limit(1);
  const [globalCard] = await db
    .select()
    .from(npcCard)
    .where(and(isNull(npcCard.saveId), eq(npcCard.name, name)))
    .limit(1);
  return snapshotFrom(saveCard, globalCard);
}

/** PUT 的字段补丁：`undefined`=沿用当前值，`null`=清空。 */
export interface PersonaPatch {
  persona?: string | null;
  conduct?: string | null;
  voice?: string | null;
  selfRef?: string | null;
  examples?: string[];
  scale?: string | null;
  scaleNote?: string | null;
}

function mergeValues(base: PersonaValues, patch: PersonaPatch): PersonaValues {
  return {
    persona: patch.persona !== undefined ? patch.persona : base.persona,
    conduct: patch.conduct !== undefined ? patch.conduct : base.conduct,
    voice: patch.voice !== undefined ? patch.voice : base.voice,
    selfRef: patch.selfRef !== undefined ? patch.selfRef : base.selfRef,
    examples: patch.examples !== undefined ? patch.examples : base.examples,
    scale: patch.scale !== undefined ? patch.scale : base.scale,
    scaleNote: patch.scaleNote !== undefined ? patch.scaleNote : base.scaleNote,
  };
}

/** 把补丁规范化：文本 trim、空串转 null；示例逐条 trim。 */
export function normalizePatch(patch: {
  persona?: string | null;
  conduct?: string | null;
  voice?: string | null;
  selfRef?: string | null;
  examples?: string[] | null;
  scale?: string | null;
  scaleNote?: string | null;
}): PersonaPatch {
  return {
    ...(patch.persona !== undefined ? { persona: normalizePersonaText(patch.persona) } : {}),
    ...(patch.conduct !== undefined ? { conduct: normalizePersonaText(patch.conduct) } : {}),
    ...(patch.voice !== undefined ? { voice: normalizePersonaText(patch.voice) } : {}),
    ...(patch.selfRef !== undefined ? { selfRef: normalizePersonaText(patch.selfRef) } : {}),
    ...(patch.examples !== undefined ? { examples: normalizeExamples(patch.examples) } : {}),
    // 尺度是枚举，不做 trim 之外的规范化；空串视作未填（null）。
    ...(patch.scale !== undefined
      ? { scale: patch.scale === null ? null : normalizePersonaText(patch.scale) }
      : {}),
    ...(patch.scaleNote !== undefined ? { scaleNote: normalizePersonaText(patch.scaleNote) } : {}),
  };
}

/**
 * 保存本存档的人设卡。
 *
 * - 本存档还没有卡：以全局卡为底复制一份，只写本存档；
 * - 已有卡：按补丁更新；
 * - `expectedUpdatedAt` 必须等于当前生效卡的更新时间（都没有卡时为 null），否则 409；
 * - 行锁/条件更新 + 唯一约束兜底，并发写不会静默覆盖。
 */
export async function savePersonaSnapshot(input: {
  saveId: string;
  name: string;
  patch: PersonaPatch;
  expectedUpdatedAt: string | null;
  db?: Db;
}): Promise<PersonaSnapshot> {
  const db = input.db ?? getDb();
  return db.transaction(async (tx) => {
    const [saveCard] = await tx
      .select()
      .from(npcCard)
      .where(and(eq(npcCard.saveId, input.saveId), eq(npcCard.name, input.name)))
      .limit(1);
    const [globalCard] = await tx
      .select()
      .from(npcCard)
      .where(and(isNull(npcCard.saveId), eq(npcCard.name, input.name)))
      .limit(1);

    const expectedMs = input.expectedUpdatedAt === null ? null : new Date(input.expectedUpdatedAt).getTime();
    const currentMs = saveCard?.updatedAt
      ? saveCard.updatedAt.getTime()
      : globalCard?.updatedAt
        ? globalCard.updatedAt.getTime()
        : null;
    if (expectedMs !== currentMs) throw new PersonaConflictError();

    const merged = mergeValues(toValues(saveCard ?? globalCard), input.patch);
    const invalid = validatePersonaValues(merged);
    if (invalid) throw new PersonaValidationError(invalid);

    if (saveCard) {
      // 乐观锁按**毫秒**比较：drizzle 读出的 Date 只到毫秒，而 Postgres now() 是微秒。
      // 直接用 eq(updatedAt, saveCard.updatedAt) 在真 PG 上永远不命中（PGlite 掩盖过
      // 这个问题，PR #40 审阅复现：第二次保存起一律 409）。写入与比较统一截断到毫秒。
      const updated = await tx
        .update(npcCard)
        .set({ ...merged, updatedAt: sql`date_trunc('milliseconds', now())` })
        .where(and(
          eq(npcCard.id, saveCard.id),
          // 右侧显式转 timestamptz：postgres.js 不在裸 sql 参数里做 Date 序列化，
          // 而 drizzle 的 eq() 会走列编码。PGlite 两种都收，真 PG 只认字符串。
          sql`date_trunc('milliseconds', ${npcCard.updatedAt}) = ${saveCard.updatedAt.toISOString()}::timestamptz`,
        ))
        .returning();
      if (updated.length === 0) throw new PersonaConflictError();
    } else {
      try {
        await tx.insert(npcCard).values({
          saveId: input.saveId,
          name: input.name,
          persona: merged.persona,
          conduct: merged.conduct,
          voice: merged.voice,
          selfRef: merged.selfRef,
          examples: merged.examples,
          scale: merged.scale,
          scaleNote: merged.scaleNote,
          // 首次插入也显式写毫秒值，不依赖默认 now()（避免下一次保存比较不到）。
          updatedAt: sql`date_trunc('milliseconds', now())`,
        });
      } catch (error) {
        // 并发首次编辑：唯一约束 (save_id, name) 兜底，返回 409 让界面刷新。
        if (pgErrorCode(error) === "23505") throw new PersonaConflictError("人设已被并发修改，请重新读取后再保存");
        throw error;
      }
    }

    // 读回同一事务里的最终状态，保证返回的就是落库值。
    const [finalSave] = await tx
      .select()
      .from(npcCard)
      .where(and(eq(npcCard.saveId, input.saveId), eq(npcCard.name, input.name)))
      .limit(1);
    const [finalGlobal] = await tx
      .select()
      .from(npcCard)
      .where(and(isNull(npcCard.saveId), eq(npcCard.name, input.name)))
      .limit(1);
    return snapshotFrom(finalSave, finalGlobal);
  });
}

/** 恢复默认：删除本存档卡，之后重新读全局卡。 */
export async function resetPersonaSnapshot(input: {
  saveId: string;
  name: string;
  db?: Db;
}): Promise<PersonaSnapshot> {
  const db = input.db ?? getDb();
  await db
    .delete(npcCard)
    .where(and(eq(npcCard.saveId, input.saveId), eq(npcCard.name, input.name)));
  return loadPersonaSnapshot(input.saveId, input.name, db);
}
