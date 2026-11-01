/**
 * 导演提示的表操作（SPEC §4.9「导演提示」第 3、5、8 条；A⑨ 运行服务）。
 *
 * 纯 DB 层：不读对话设置、不调模型、不碰 message/世界/引擎。纪律：
 * - 所有查询都带 `conversation_id + save_id + user_id`，跨用户/跨存档一律当不存在；
 * - **「最多一条未用提示」由部分唯一索引兜底**（`status = 'unused'`），不靠代码先查后写；
 * - **取用是一条原子 UPDATE**：把一条 unused 且正文非空的提示标成 used 并返回，
 *   并发时只有一个请求拿到（`FOR UPDATE SKIP LOCKED` + 单条语句）；
 * - 生成前先用 `claimDirectorTrigger` 插入一条 `status='used'`、`note=''` 的占位行，
 *   把「本次触发已发生」持久化：失败/空输出/非法 JSON 都保持占位，不逐轮重试，
 *   也防并发 after() 重复生成。
 */

import { and, eq, sql } from "drizzle-orm";

import type { Db } from "@/db";
import { directorNote } from "@/db/schema";

/** 一场单聊 + 归属（存档/账号）的过滤三元组；所有表操作都必须带上。 */
export interface DirectorNoteScope {
  conversationId: string;
  saveId: string;
  userId: string;
}

/**
 * 该单聊是否已有一条可注入的未用提示。
 *
 * 只作为触发判定的输入（`shouldRunDirector`）；真正的互斥仍靠部分唯一索引与原子取用。
 */
export async function hasUnusedDirectorNote(db: Db, scope: DirectorNoteScope): Promise<boolean> {
  const [row] = await db
    .select({ id: directorNote.id })
    .from(directorNote)
    .where(
      and(
        eq(directorNote.conversationId, scope.conversationId),
        eq(directorNote.saveId, scope.saveId),
        eq(directorNote.userId, scope.userId),
        eq(directorNote.status, "unused"),
        sql`${directorNote.note} <> ''`,
      ),
    )
    .limit(1);
  return Boolean(row);
}

/**
 * 原子取用一条未用提示：**一条 UPDATE**，把选中的行标成 used 并返回正文。
 *
 * 子查询用 `FOR UPDATE SKIP LOCKED`：两个回复并发时，先到的锁住该行并取走，
 * 另一个跳过已锁行、查不到可更新目标，返回 null。调用方据此决定「本轮没有提示」，
 * 不会重复注入、也不会把同一条提示发给两轮。
 */
export async function takeDirectorNote(
  db: Db,
  scope: DirectorNoteScope,
): Promise<{ id: string; note: string } | null> {
  const picked = sql`(
    select ${directorNote.id} from ${directorNote}
    where ${directorNote.conversationId} = ${scope.conversationId}
      and ${directorNote.saveId} = ${scope.saveId}
      and ${directorNote.userId} = ${scope.userId}
      and ${directorNote.status} = 'unused'
      and ${directorNote.note} <> ''
    order by ${directorNote.createdAt} asc, ${directorNote.id} asc
    limit 1
    for update skip locked
  )`;

  const [taken] = await db
    .update(directorNote)
    .set({ status: "used", usedAt: sql`now()` })
    .where(
      and(
        eq(directorNote.conversationId, scope.conversationId),
        eq(directorNote.saveId, scope.saveId),
        eq(directorNote.userId, scope.userId),
        eq(directorNote.status, "unused"),
        sql`${directorNote.note} <> ''`,
        sql`${directorNote.id} = ${picked}`,
      ),
    )
    .returning();
  return taken ? { id: taken.id, note: taken.note } : null;
}

/**
 * 作废该账号所有未用提示（SPEC §4.9 第 7 条：关闭开关时作废）。
 *
 * 返回作废条数。只动本账号；跨存档一并作废是刻意的——开关按账号生效。
 */
export async function voidUnusedDirectorNotes(db: Db, userId: string): Promise<number> {
  const rows = await db
    .update(directorNote)
    .set({ status: "voided", voidedAt: sql`now()` })
    .where(and(eq(directorNote.userId, userId), eq(directorNote.status, "unused")))
    .returning();
  return rows.length;
}

/**
 * 认领一次触发：插入占位行（`status='used'`、`note=''`、`trigger_seq`）。
 *
 * `(conversation_id, trigger_seq)` 唯一 + `ON CONFLICT DO NOTHING`：
 * 同一玩家轮次只有第一个插入成功，返回 id；并发的第二个返回 null，
 * 直接跳过生成——这就是「失败不逐轮重试」和「并发不重复生成」的落点。
 */
export async function claimDirectorTrigger(
  db: Db,
  input: DirectorNoteScope & { triggerSeq: number },
): Promise<{ id: string } | null> {
  const [claimed] = await db
    .insert(directorNote)
    .values({
      conversationId: input.conversationId,
      saveId: input.saveId,
      userId: input.userId,
      note: "",
      status: "used",
      triggerSeq: input.triggerSeq,
    })
    .onConflictDoNothing()
    .returning();
  return claimed ? { id: claimed.id } : null;
}

/**
 * 把占位行补成一条可注入提示：`status='unused'`、写 note、清 used_at。
 *
 * 失败/空 note/超长/非法 JSON 时调用方**不调用本函数**，占位保持 used。
 * 若同时已存在另一条 unused，部分唯一索引会让本次 UPDATE 失败——由调用方吞掉，
 * 不会出现两条可注入提示。
 */
export async function completeDirectorTrigger(
  db: Db,
  input: { id: string; userId: string; saveId: string; note: string },
): Promise<{ id: string; note: string } | null> {
  if (!input.note.trim()) return null;
  const [completed] = await db
    .update(directorNote)
    .set({ status: "unused", note: input.note, usedAt: null })
    .where(
      and(
        eq(directorNote.id, input.id),
        eq(directorNote.userId, input.userId),
        eq(directorNote.saveId, input.saveId),
        eq(directorNote.status, "used"),
      ),
    )
    .returning();
  return completed ? { id: completed.id, note: completed.note } : null;
}
