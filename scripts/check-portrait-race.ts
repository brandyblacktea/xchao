#!/usr/bin/env tsx
/**
 * 立绘「跨别名组合唯一」与「手动优先」的真实并发回归（审阅 R17-2 / F5）。
 *
 * ## 为什么必须用真 PostgreSQL
 *
 * `SELECT … FOR UPDATE` 的行锁语义是 Postgres 的，不是 PGlite 的。PGlite 是单连接
 * WASM 版，两个「并发」请求本来就串行，测了等于没测。
 *
 * ## 验三件事
 *
 * 1. **跨别名组合唯一**：库里已有「姓名写法」的同一组合时，用稳定 ID 再传同组合
 *    必须被拒（这是审阅 R17-2 复现的那条）。
 * 2. **并发不重复**：同一人物同一组合被 N 个连接同时上传，**只有一个成功**，
 *    其余明确报「已经有一套」，不留两份。
 * 3. **并发不丢旧图**：并发上传不同组合时，旧行与图片字节都还在；
 *    手动选中的那条不被 AI 覆盖（F5）。
 *
 * 用法（只允许本机测试库）：
 *
 *   DATABASE_URL=postgres://xchao:xchao@127.0.0.1:5432/xchao_check npm run db:migrate
 *   DATABASE_URL=… npx tsx scripts/check-portrait-race.ts
 *
 * 退出码：0 全过；1 有失败。
 */

import { and, eq } from "drizzle-orm";

import { getDb } from "../src/db";
import { portrait, save, saveFile } from "../src/db/schema";
import { writeDir } from "../src/engine-client/dir";
import { seedOrgExt } from "../src/lib/org/seed";
import {
  PortraitError,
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

const results: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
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

const ROSTER = [{ name: "苏婉诗", post: "贵妃", org: "后宫", fac: "neiwan", fen: "贵妃", since: 0 }];

async function newSave(name: string): Promise<{ id: string; stableId: string }> {
  const db = getDb();
  const [row] = await db
    .insert(save)
    .values({ userId: DEFAULT_USER_ID, name, rulesVersion: "review" })
    .returning();
  const id = row!.id;
  const { ext } = seedOrgExt(id, ROSTER);
  ext.revision = 1;
  ext.enabledAtTurn = 0;
  await db.transaction((tx) =>
    writeDir(tx, id, {
      "world.json": Buffer.from(JSON.stringify({ turn: 1, date: "测", roster: ROSTER, org_ext: ext })),
      "log.md": Buffer.from("x\n"),
    }),
  );
  return { id, stableId: ext.characters[0]!.id };
}

async function dropSave(id: string): Promise<void> {
  await getDb().delete(save).where(eq(save.id, id));
}

async function main(): Promise<void> {
  // ── 1. 跨别名组合唯一（R17-2）──
  {
    const { id, stableId } = await newSave("R17-2 跨别名");
    const db = getDb();
    // 直接造「姓名写法」的旧行（模拟启用扩展前上传）
    await db.transaction(async (tx) => {
      await tx.insert(saveFile).values({
        saveId: id, path: "portraits/legacy.png", content: png(), size: png().length, sha256: "legacy",
      });
      await tx.insert(portrait).values({
        saveId: id, characterId: "苏婉诗", characterKey: "苏婉诗",
        outfit: "朝服", expression: "平静", state: "常态",
        path: "portraits/legacy.png", width: 600, height: 900, selected: true, source: "manual",
      });
    });

    let rejected = false;
    let message = "";
    try {
      await uploadPortrait({
        saveId: id, userId: DEFAULT_USER_ID, characterKey: stableId,
        bytes: png(), outfit: "朝服", expression: "平静", state: "常态",
      });
    } catch (err) {
      rejected = err instanceof PortraitError;
      message = err instanceof Error ? err.message.slice(0, 40) : String(err);
    }
    check("R17-2 姓名旧行存在时，稳定 ID 上传同组合被拒", rejected, message);

    // 旧图不能被丢
    const rows = await db.select().from(portrait).where(eq(portrait.saveId, id));
    check("R17-2 旧图仍在（不删行、不改图片路径）", rows.length === 1 && rows[0]!.path === "portraits/legacy.png", `行数=${rows.length}`);

    // 归一发生在「检查通过之后、写入之前」。这次是被**拒绝**的路径，所以旧行还是
    // 原写法——这是对的：拒绝不该顺手改数据。真正要验的归一在下一条（成功路径）。
    const library = await loadPortraitLibrary(id, DEFAULT_USER_ID, stableId);
    check("R17-2 被拒后旧图仍能被读到（按稳定 ID 查得到）", library.current?.path === "portraits/legacy.png",
      `current=${library.current?.path ?? null}`);
    check("R17-2 被拒后没有新增行", library.all.length === 1, `套数=${library.all.length}`);
    await dropSave(id);
  }

  // ── 1b. 成功路径会把历史写法归一 ──
  {
    const { id, stableId } = await newSave("R17-2 归一成功路径");
    const db = getDb();
    await db.transaction(async (tx) => {
      await tx.insert(saveFile).values({
        saveId: id, path: "portraits/legacy2.png", content: png(), size: png().length, sha256: "legacy2",
      });
      await tx.insert(portrait).values({
        saveId: id, characterId: "苏婉诗", characterKey: "苏婉诗",
        outfit: "朝服", expression: "平静", state: "常态",
        path: "portraits/legacy2.png", width: 600, height: 900, selected: true, source: "manual",
      });
    });
    // 传一个**不同**组合：应成功，并把旧行的身份一并归一
    await uploadPortrait({
      saveId: id, userId: DEFAULT_USER_ID, characterKey: stableId,
      bytes: png(), outfit: "常服", expression: "含笑", state: "常态",
    });
    const rows = await db.select().from(portrait).where(eq(portrait.saveId, id));
    check("R17-2 成功上传后，同一人物的历史写法被归一", rows.every((r) => r.characterId === stableId),
      rows.map((r) => `${r.outfit}:${r.characterId}`).join("、"));
    check("R17-2 归一后旧图仍在", rows.some((r) => r.path === "portraits/legacy2.png"), `${rows.length} 行`);
    await dropSave(id);
  }

  // ── 2. 并发：同一组合只有一个成功（R17-2）──
  {
    const { id, stableId } = await newSave("R17-2 并发同组合");
    const N = 6;
    const settled = await Promise.all(
      Array.from({ length: N }, (_, i) =>
        uploadPortrait({
          saveId: id, userId: DEFAULT_USER_ID, characterKey: stableId,
          bytes: png(), outfit: "朝服", expression: "平静", state: "常驻",
          select: i === 0,
        }).then(() => ({ ok: true as const })).catch((e: unknown) => ({ ok: false as const, e })),
      ),
    );
    const okCount = settled.filter((r) => r.ok).length;
    check(`R17-2 并发 ${N} 次上传同一组合，只有一个成功`, okCount === 1, `成功 ${okCount} 次`);

    const rows = await getDb().select().from(portrait).where(and(eq(portrait.saveId, id), eq(portrait.outfit, "朝服")));
    check("R17-2 库里只有一套（没有重复行）", rows.length === 1, `行数=${rows.length}`);
    await dropSave(id);
  }

  // ── 3. 并发：不同组合都保留，旧图不丢 ──
  {
    const { id, stableId } = await newSave("R17-2 并发不同组合");
    const outfits = ["朝服", "常服", "甲胄", "便服"];
    await Promise.all(outfits.map((o) =>
      uploadPortrait({ saveId: id, userId: DEFAULT_USER_ID, characterKey: stableId, bytes: png(), outfit: o, select: false }),
    ).map((p) => p.catch((e: unknown) => e)));
    const rows = await getDb().select().from(portrait).where(eq(portrait.saveId, id));
    const got = new Set(rows.map((r) => r.outfit));
    check("R17-2 并发上传不同组合：都留下", outfits.every((o) => got.has(o)), `得到 ${[...got].join("、")}`);
    check("R17-2 并发上传：图片字节都在", rows.length === outfits.length, `行数=${rows.length}`);
    await dropSave(id);
  }

  // ── 4. 手动优先（F5，与上一轮同一判据，防回归）──
  {
    const { id, stableId } = await newSave("F5 手动优先");
    const manualTarget = await uploadPortrait({
      saveId: id, userId: DEFAULT_USER_ID, characterKey: stableId, bytes: png(), outfit: "手动目标",
    });
    await uploadPortrait({
      saveId: id, userId: DEFAULT_USER_ID, characterKey: stableId, bytes: png(), outfit: "AI目标", select: false,
    });

    let manualWritten!: () => void;
    let releaseManual!: () => void;
    let aiStarted!: () => void;
    const manualWrittenPromise = new Promise<void>((r) => { manualWritten = r; });
    const releasePromise = new Promise<void>((r) => { releaseManual = r; });
    const aiStartedPromise = new Promise<void>((r) => { aiStarted = r; });

    const db = getDb();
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

    const manual = selectPortrait(id, DEFAULT_USER_ID, stableId, manualTarget.id);
    await manualWrittenPromise;
    const ai = suggestPortraitSwitch(id, DEFAULT_USER_ID, stableId, { outfit: "AI目标" });
    await aiStartedPromise;
    await new Promise((r) => setTimeout(r, 300));
    releaseManual();
    const [, aiResult] = await Promise.all([manual, ai]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (db as any).transaction = original;

    const current = (await loadPortraitLibrary(id, DEFAULT_USER_ID, stableId)).current;
    check("F5 手动选择不被晚到的 AI 建议覆盖", current?.id === manualTarget.id,
      `finalSource=${current?.source ?? null} aiSwitched=${aiResult.switched}`);
    await dropSave(id);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，${failed.length} 未过` : ""}`);
  process.exit(failed.length === 0 ? 0 : 1);
}

void main();
