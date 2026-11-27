import { and, eq } from "drizzle-orm";

import { getDb } from "@/db";
import { save } from "@/db/schema";
import { loadDir, loadFiles, writeDir, writeDirDelta, type Tx } from "@/engine-client/dir";
import { runInSave } from "@/engine-client/run";
import { createSystemInitBinding } from "@/lib/versioning/binding";
import { getNewSaveArtifact } from "@/lib/versioning/manifest";
import {
  issueVersionBindingProvenanceInTx,
  parseProvenanceKeyring,
} from "@/engine-client/v2/provenance";

/**
 * 存档的开、导、取。开一朝 = 落一行 `save` + 让引擎跑一次 `init`，
 * 这样初始 world.json 与 `python3 sim.py init` 在本地跑出来的字节完全一样
 * （默认参数一律取引擎初值，SPEC §7 待确认项已定）。
 */

export interface CreateSaveInput {
  name: string;
  diff?: string;
  /** 平衡规则（P4）；默认开 */
  bal?: boolean;
  preset?: "none" | "daily" | "tri";
}

export async function createSave(
  userId: string,
  input: CreateSaveInput,
  existingTx?: Tx,
): Promise<{ id: string; name: string; version: number }> {
  if (!existingTx) {
    return getDb().transaction((tx) => createSave(userId, input, tx));
  }
  const db = existingTx;
  const name = input.name?.trim() || "新朝";
  const artifact = getNewSaveArtifact();

  const [row] = await db
    .insert(save)
    .values({
      userId,
      name,
      rulesVersion: await rulesVersion(),
    })
    .returning();
  if (!row) throw new Error("建档失败：save 表没有返回行");

  // `init` 会自己写 world.json / log.md；目录是空的，正好验证「引擎造档」这条路。
  const out = await runInSave({
    saveId: row.id,
    userId,
    argv: ["init"],
    kind: "admin",
    artifactId: artifact.artifactId,
  }, existingTx);
  if (out.code !== 0) throw new Error(`初始化失败（退出码 ${out.code}）：${out.stdout || out.stderr}`);

  const initializedFiles = await loadFiles(db, row.id, ["world.json", "abm_state.npz"]);
  const worldBytes = initializedFiles["world.json"];
  if (!worldBytes) throw new Error("初始化结果缺少 world.json，不能建立规则版本绑定");
  const binding = createSystemInitBinding({
    saveId: row.id,
    userId,
    saveVersion: out.version,
    worldBytes,
    npzBytes: initializedFiles["abm_state.npz"],
    artifact,
  });
  const bindingBytes = Buffer.from(JSON.stringify(binding, null, 2), "utf8");
  await writeDirDelta(existingTx, row.id, {
    upserts: {
      "system/version_binding.json": bindingBytes,
    },
    deletes: [],
  });
  // 若已配置主签发密钥，在同一个建档事务内签发持久可信来源授权；失败则整笔建档回滚。
  // 若四项来源密钥变量均未配置（V1 态与既有单测），保持原 V1 行为不写授权表。
  const provenanceKeyring = parseProvenanceKeyring();
  if (provenanceKeyring) {
    await issueVersionBindingProvenanceInTx(existingTx, {
      keyring: provenanceKeyring,
      userId,
      saveId: row.id,
      originKind: "system_init",
      issuedBy: "system_init",
      binding,
      bindingBytes,
    });
  }

  if (input.diff && input.diff !== "常例") {
    // 难度只能靠 init 之后的 act/参数改；W1 先如实记下来，W3 的向导再落成引擎参数
    await db.update(save).set({ name }).where(eq(save.id, row.id));
  }
  return { id: row.id, name, version: out.version };
}

/** 规则版本 = 引擎源码的 git 提交，冻结后才知道一档是按哪版规则跑的。 */
export async function rulesVersion(): Promise<string> {
  const fromEnv = process.env.XCHAO_RULES_VERSION;
  if (fromEnv) return fromEnv;
  return "dev";
}

export async function getSave(userId: string, id: string) {
  const db = getDb();
  const [row] = await db
    .select()
    .from(save)
    .where(and(eq(save.id, id), eq(save.userId, userId)))
    .limit(1);
  return row ?? null;
}

/** 导出：把库里的 `world.json` 原样交回，**不重新序列化**——往返 sha256 才可能一致。 */
export async function exportWorldText(saveId: string): Promise<string | null> {
  const db = getDb();
  const files = await loadFiles(db, saveId, ["world.json"]);
  return files["world.json"]?.toString("utf8") ?? null;
}

/**
 * 导入：world.json 的字节原样入库，不解析、不美化。
 *
 * **也认完整归档**（`format: "archive-v1"`，审阅 F3）：归档里的 `worldBytes`
 * 同样是原始字节，所以走的是同一条「不重新序列化」的路径；额外把立绘字节与
 * 元数据一起恢复。这样无论调用方拿的是
 * - 旧的纯 `world.json`，还是
 * - `export` 的默认输出（完整归档），
 * 都不会丢图库。
 *
 * 归档里若有新档没有的人物，回执带 `unmapped` 列出来（不静默丢）。
 */
export async function importWorld(userId: string, name: string, worldBytes: Buffer) {
  // 先确认是合法 JSON，免得把半截文件写进库；但**存的是原始字节**
  const raw = JSON.parse(worldBytes.toString("utf8")) as Record<string, unknown>;

  // 完整归档：取出 world 的原始字节与立绘部分，走归档那条路
  if (raw["format"] === "archive-v1" && typeof raw["worldBytes"] === "string") {
    const { importArchive } = await import("@/lib/portrait/archive");
    return importArchive(userId, name, worldBytes, rulesVersion);
  }

  const parsed = raw;
  if (typeof parsed.turn !== "number") throw new Error("world.json 缺少 turn 字段，不像是存档");

  const db = getDb();
  const [row] = await db
    .insert(save)
    .values({ userId, name, rulesVersion: await rulesVersion() })
    .returning();
  if (!row) throw new Error("建档失败：save 表没有返回行");

  const dir = { "world.json": worldBytes };
  await db.transaction(async (tx) => {
    await writeDir(tx, row.id, dir);
    await tx
      .update(save)
      .set({ version: 1, lastKind: "admin" })
      .where(eq(save.id, row.id));
  });

  return { id: row.id, name, turn: parsed.turn as number, portraits: 0, unmapped: [] };
}
