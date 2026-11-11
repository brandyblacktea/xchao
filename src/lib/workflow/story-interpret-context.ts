import { and, eq } from "drizzle-orm";

import { save } from "@/db/schema";
import { loadFiles, type Tx } from "@/engine-client/dir";
import {
  projectStoryInterpretContext,
  type StoryInterpretContext,
} from "@/prompts/story-interpret-context";

/** 仅在当前用户的存档中读取世界原文，为口谕提示词组装最小只读上下文。 */
export async function loadStoryInterpretContext(
  db: { select: Tx["select"] },
  saveId: string,
  userId: string,
): Promise<StoryInterpretContext> {
  const [owned] = await db.select({ id: save.id }).from(save)
    .where(and(eq(save.id, saveId), eq(save.userId, userId))).limit(1);
  if (!owned) return { cos: null };
  const files = await loadFiles(db as Tx, saveId, ["world.json"]);
  if (!files["world.json"]) return { cos: null };
  let world: unknown;
  try {
    world = JSON.parse(files["world.json"].toString("utf8"));
  } catch {
    // 无法读取名册时禁用商号提案，仍允许原有的纯文字起草。
    return { cos: null };
  }
  return projectStoryInterpretContext(world);
}
