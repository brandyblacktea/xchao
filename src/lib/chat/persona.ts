import { and, eq, isNull } from "drizzle-orm";

import type { Db } from "@/db";
import { npcCard } from "@/db/schema";
import type { NpcChatPersona } from "@/prompts/npc-chat";

/**
 * 读角色卡：优先本存档的卡，其次全局默认卡；都没有就明确返回「未提供」。
 * 单聊与会议共用同一份人设，避免两处各读一套、口吻漂移。
 */
export async function loadNpcPersona(db: Db, saveId: string, name: string): Promise<NpcChatPersona> {
  const [saveCard] = await db
    .select()
    .from(npcCard)
    .where(and(eq(npcCard.saveId, saveId), eq(npcCard.name, name)))
    .limit(1);
  const [globalCard] = saveCard
    ? []
    : await db
        .select()
        .from(npcCard)
        .where(and(isNull(npcCard.saveId), eq(npcCard.name, name)))
        .limit(1);
  const card = saveCard ?? globalCard;
  return {
    name,
    persona: card?.persona ?? null,
    conduct: card?.conduct ?? null,
    voice: card?.voice ?? null,
    selfRef: card?.selfRef ?? null,
    examples: parseExamples(card?.examples),
    scale: card?.scale ?? null,
    scaleNote: card?.scaleNote ?? null,
  };
}

function parseExamples(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
}
