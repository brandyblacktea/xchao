/**
 * **生成入口专用**的人物严格解析（D⑥‴ 第三轮审阅）。
 *
 * 与手动编辑的 `resolvePersonaTarget` 分开：
 * - 公共前置（save/userId 归属、world.json 有效）复用 `loadPersonaWorldContext`；
 * - 有 org_ext：只认 ext.characters（与手动一致）；
 * - 有显式 roster：只认 roster 姓名 ∪ 本档 roster_gone；
 * - 旧档无名册：只认本档 roster_gone ∪ 引擎权威默认名册
 *   （`meta.rosterDefaults`，回退 `meta.roster` 键）；引擎元数据不可用 → 抛
 *   `PersonaTargetUnavailableError`，由路由回 503 且不调用模型。
 *
 * **不**使用默认宽松布尔参数，也**不**把「用户手动写过 npc_card」当作人物存在证据。
 */

import { fetchEngineMeta } from "@/ai/meta";
import { getDb, type Db } from "@/db";
import { readOrgExt } from "@/lib/org/schema";

import { loadPersonaWorldContext, type PersonaTarget } from "./persona-store";

/** 引擎元数据/名册服务暂不可用：不是「人物不存在」，供路由回 503 而不是 404。 */
export class PersonaTargetUnavailableError extends Error {
  constructor() {
    super("人设服务暂不可用，请稍后重试");
    this.name = "PersonaTargetUnavailableError";
  }
}

function rosterGoneNames(world: Record<string, unknown>): string[] {
  if (!Array.isArray(world["roster_gone"])) return [];
  return (world["roster_gone"] as unknown[]).filter(
    (name): name is string => typeof name === "string" && name.trim().length > 0,
  );
}

export async function resolvePersonaTargetForGeneration(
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

  const goneNames = rosterGoneNames(world);

  const roster = world["roster"];
  if (Array.isArray(roster)) {
    const names = new Set(goneNames);
    for (const row of roster) {
      if (row && typeof row === "object" && typeof (row as { name?: unknown }).name === "string") {
        names.add((row as { name: string }).name);
      }
    }
    return names.has(raw) ? { name: raw, stableId: null } : null;
  }

  // 旧档无名册：本档 roster_gone 不依赖引擎；其余姓名必须落在引擎权威默认名册。
  if (goneNames.includes(raw)) return { name: raw, stableId: null };
  let defaultNames: string[] = [];
  try {
    const meta = await fetchEngineMeta();
    defaultNames = meta.rosterDefaults?.length
      ? meta.rosterDefaults.map((row) => row.name)
      : Object.keys(meta.roster);
  } catch {
    throw new PersonaTargetUnavailableError();
  }
  return defaultNames.includes(raw) ? { name: raw, stableId: null } : null;
}
