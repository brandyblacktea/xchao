/** 只在独立本机 PostgreSQL 上，复验玩家手动选择与晚到 AI 建议的提交顺序。 */
import { eq } from "drizzle-orm";
import { getDb } from "../../src/db";
import { DEFAULT_USER_ID } from "../../src/auth/user";
import { save } from "../../src/db/schema";
import { writeDir } from "../../src/engine-client/dir";
import { seedOrgExt } from "../../src/lib/org/seed";
import { uploadPortrait, selectPortrait, suggestPortraitSwitch, loadPortraitLibrary } from "../../src/lib/portrait/store";

const url = process.env.DATABASE_URL ?? "";
if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) throw new Error("只允许本机独立测试库");
const db = getDb();
const [row] = await db.insert(save).values({ userId: DEFAULT_USER_ID, name: "立绘并发复验", rulesVersion: "review" }).returning();
const id = row!.id;
const roster = [{ name: "苏婉诗", post: "贵妃", org: "后宫", fac: "neiwan" }];
const ext = seedOrgExt(id, roster).ext;
await db.transaction(tx => writeDir(tx, id, { "world.json": Buffer.from(JSON.stringify({ turn: 1, roster, org_ext: ext })) }));
const bytes = Buffer.alloc(64);
bytes.write("\x89PNG", 0, "binary");
bytes.writeUInt32BE(600, 16); bytes.writeUInt32BE(900, 20);
const a = await uploadPortrait({ saveId: id, userId: DEFAULT_USER_ID, characterKey: ext.characters[0]!.id, bytes, outfit: "手动目标" });
await uploadPortrait({ saveId: id, userId: DEFAULT_USER_ID, characterKey: ext.characters[0]!.id, bytes, outfit: "AI目标" });

let manualWrites!: () => void, releaseManual!: () => void, aiTransaction!: () => void;
const manualWritten = new Promise<void>(r => { manualWrites = r; });
const release = new Promise<void>(r => { releaseManual = r; });
const aiStarted = new Promise<void>(r => { aiTransaction = r; });
const original = db.transaction.bind(db);
let transactionNo = 0;
(db as any).transaction = (fn: (tx: any) => Promise<any>) => {
  const no = ++transactionNo;
  if (no === 2) aiTransaction();
  return original(async tx => {
    const result = await fn(tx);
    if (no === 1) { manualWrites(); await release; }
    return result;
  });
};
const manual = selectPortrait(id, DEFAULT_USER_ID, ext.characters[0]!.id, a.id);
await manualWritten;
const ai = suggestPortraitSwitch(id, DEFAULT_USER_ID, ext.characters[0]!.id, { outfit: "AI目标" });
await aiStarted;
releaseManual();
await Promise.all([manual, ai]);
(db as any).transaction = original;
const current = (await loadPortraitLibrary(id, DEFAULT_USER_ID, ext.characters[0]!.id)).current;
console.log(JSON.stringify({ manualSelectionPreserved: current?.id === a.id, finalSource: current?.source }));
await db.delete(save).where(eq(save.id, id));
process.exit(current?.id === a.id ? 0 : 1);
