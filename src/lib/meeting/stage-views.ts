import { speechOnly, stripInnerVoice } from "@/lib/chat/stage-directions";

/**
 * 会议发言的可见性投影（SPEC §4.9「会议」款，2026-10-31 产品方追加）。
 *
 * 两条规矩：
 * 1. **心声是私密的**：生成某位参会者的发言时，历史里**别人**发言的〔〕心理活动
 *    必须去掉，只留台词与动作；该参会者**自己**以前发言里的心理活动可以保留。
 * 2. **纪要与决议只看台词**：喂给书记官的发言只留台词，动作与心理活动都去掉。
 *
 * 这里只做「喂给模型/纪要的文本」投影；库里保存的消息原文不动。
 */

export interface MeetingSpeechRow {
  messageId: string;
  roundNo: number;
  speaker: string;
  characterId?: string | null;
  body: string;
}

export interface VisibleMeetingSpeech {
  messageId: string;
  roundNo: number;
  speaker: string;
  body: string;
}

/**
 * 生成 `speakerCharacterId` 的发言时，历史可见发言：
 * 自己的发言原样；别人的发言去心理活动、保留台词与动作。
 */
export function historyForSpeaker(
  rows: MeetingSpeechRow[],
  speakerCharacterId: string,
): VisibleMeetingSpeech[] {
  return rows.map((row) => ({
    messageId: row.messageId,
    roundNo: row.roundNo,
    speaker: row.speaker,
    body:
      row.characterId !== null
      && row.characterId !== undefined
      && row.characterId === speakerCharacterId
        ? row.body
        : stripInnerVoice(row.body),
  }));
}

/**
 * 生成会议纪要时喂给书记官的发言：只留台词。
 * 动作与心理活动都去掉（纪要里的意见/分歧/待办/候选不得以它们为依据）。
 */
export function summarySpeeches(rows: MeetingSpeechRow[]): VisibleMeetingSpeech[] {
  return rows.map((row) => ({
    messageId: row.messageId,
    roundNo: row.roundNo,
    speaker: row.speaker,
    body: speechOnly(row.body),
  }));
}
