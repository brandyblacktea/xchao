#!/usr/bin/env tsx
/**
 * 立绘「手动优先」的真实并发回归（审阅 F5）。
 *
 * ## 为什么必须用真 PostgreSQL
 *
 * `SELECT … FOR UPDATE` 的行锁语义是 Postgres 的，不是 PGlite 的。PGlite 是单连接
 * WASM 版，两个「并发」请求本来就串行，测了等于没测。
 *
 * ## 复现的竞争窗口
 *
 * 1. 玩家的手动选择事务已写入但**尚未提交**；
 * 2. AI 读到旧状态（`upload`），通过「不是 manual」的检查，进入自己的选择事务；
 * 3. 手动提交；
 * 4. AI 随后提交 → 覆盖玩家的选择。
 *
 * 修法是把「读当前状态 → 判手动优先 → 选目标 → 写」全放进一个事务，并先对同人物的
 * 行加 `FOR UPDATE`。于是 AI 那一步会**等**手动事务提交，提交后再读就是 `manual`，
 * 按规则让路。这个脚本就是证明它真的等。
 *
 * 用法（只允许本机测试库）：
 *
 *   DATABASE_URL=postgres://xchao:xchao@127.0.0.1:5432/xchao_check npm run db:migrate
 *   DATABASE_URL=… npx tsx scripts/check-portrait-race.ts
 *
 * 退出码：0 手动选择被保住；1 被 AI 覆盖（就是审阅复现的那个结果）。
 */

import { eq } from "drizzle-orm";

import { getDb } from "../src/db";
import { save } from "../src/db/schema";
import { writeDir } from "../src/engine-client/dir";
import { seedOrgExt } from "../src/lib/org/seed";
import {
  loadPortraitLibrary,
  selectPortrait,
  suggestPortraitSwitch,
  uploadPortrait,
} from "../src/lib/portrait/store";
import { DEFAULT_USER_ID } from "../src/auth/user";

const url = process.env.DATABASE_URL ?? "";
if (!url || !["127.0.0.1", "localhost", "[::1]", "::1"].includes(new URL(url).hostname)) {
  throw new Error("只允许本机独立测试库（拒绝在生产或其他库上写测试数据）");
}

/** 600×900 的 PNG 头，够读宽高。 */
function png(): Buffer {
  const b = Buffer.alloc(64);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(600, 16);
  b.writeUInt32BE(900, 20);
  return b;
}

async function main(): Promise<void> {
  const db = getDb();
  const [row] = await db
    .insert(save)
    .values({ userId: DEFAULT_USER_ID, name: "立绘并发回归", rulesVersion: "review" })
    .returning();
  const id = row!.id;
  const roster = [
    { name: "苏婉诗", post: "贵妃", org: "后宫", fac: "neiwan", fen: "贵妃", since: 0 },
  ];
  const { ext } = seedOrgExt(id, roster);
  ext.revision = 1;
  ext.enabledAtTurn = 0;
  await db.transaction((tx) =>
    writeDir(tx, id, {
      "world.json": Buffer.from(JSON.stringify({ turn: 1, date: "测", roster, org_ext: ext })),
      "log.md": Buffer.from("x\n"),
    }),
  );
  const stable = ext.characters[0]!.id;

  const manualTarget = await uploadPortrait({
    saveId: id, userId: DEFAULT_USER_ID, characterKey: stable, bytes: png(), outfit: "手动目标",
  });
  await uploadPortrait({
    saveId: id, userId: DEFAULT_USER_ID, characterKey: stable, bytes: png(), outfit: "AI目标", select: false,
  });

  // ── 制造竞争：手动选择的事务先写入、卡在提交前；AI 在这段时间发起 ──
  let manualWritten!: () => void;
  let releaseManual!: () => void;
  let aiStarted!: () => void;
  const manualWrittenPromise = new Promise<void>((r) => { manualWritten = r; });
  const releasePromise = new Promise<void>((r) => { releaseManual = r; });
  const aiStartedPromise = new Promise<void>((r) => { aiStarted = r; });

  const original = db.transaction.bind(db);
  let txNo = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (db as any).transaction = (fn: (tx: unknown) => Promise<unknown>) => {
    const no = ++txNo;
    if (no === 2) aiStarted();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return original(async (tx: any) => {
      const result = await fn(tx);
      if (no === 1) { manualWritten(); await releasePromise; }
      return result;
    });
  };

  const manual = selectPortrait(id, DEFAULT_USER_ID, stable, manualTarget.id);
  await manualWrittenPromise;
  // 手动事务已写入未提交 —— 现在让 AI 去抢
  const ai = suggestPortraitSwitch(id, DEFAULT_USER_ID, stable, { outfit: "AI目标" });
  await aiStartedPromise;
  // 给 AI 一点时间尝试写入（它应该被行锁挡住）
  await new Promise((r) => setTimeout(r, 300));
  releaseManual();
  const [, aiResult] = await Promise.all([manual, ai]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (db as any).transaction = original;

  const current = (await loadPortraitLibrary(id, DEFAULT_USER_ID, stable)).current;
  const preserved = current?.id === manualTarget.id;
  console.log(JSON.stringify({
    manualSelectionPreserved: preserved,
    finalSource: current?.source ?? null,
    finalOutfit: current?.outfit ?? null,
    aiSwitched: aiResult.switched,
    aiReason: aiResult.reason ?? null,
  }, null, 2));

  await db.delete(save).where(eq(save.id, id));
  process.exit(preserved ? 0 : 1);
}

void main();
