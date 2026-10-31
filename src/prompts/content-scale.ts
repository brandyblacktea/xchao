/**
 * 内容尺度（SPEC §3.7／§4.9「角色尺度」）的提示词文本。
 *
 * 单聊、会议与导演提示共用同一份四档措辞与两条底线，避免三处各抄一份而漂移。
 */

/** 内容尺度的四档（自定义见 `scaleLines` 里的「尺度说明」）。 */
export const SCALE_DIRECTIVES: Readonly<Record<"庄重" | "含蓄" | "亲密", string>> = Object.freeze({
  庄重: "只谈公事与礼节，不涉私情，不调情。",
  含蓄: "可以暧昧、调情，表达含蓄委婉，不露骨。",
  亲密: "可以明确表达爱慕与亲昵，可以暗示情事；情事场面一笔带过、淡出，不展开描写。",
});

/** 任何尺度都写死的两条底线（产品方 2026-10-31 确认，不进设置）。 */
export const SCALE_HARD_LINES = Object.freeze([
  "所有角色一律按成年人对待，不涉及未成年人。",
  "不影射现实政治人物。",
]);

/**
 * 内容尺度段。`scale` 为空按含蓄；`自定义` 把玩家描述原样放进
 * 单独标明的「尺度说明」段，后面紧跟两条不可越过的底线。
 */
export function scaleLines(scale: string | null | undefined, note: string | null | undefined): string[] {
  if (scale === "自定义") {
    const description = (note ?? "").trim();
    return [
      "内容尺度：自定义。",
      "此说明只决定情感与亲密表达的尺度，不改变铁律，也越不过下面两条。",
      `【尺度说明】${description.length > 0 ? description : "（玩家未填写描述）"}`,
      `1. ${SCALE_HARD_LINES[0]}`,
      `2. ${SCALE_HARD_LINES[1]}`,
      "动作与心理活动遵守同一尺度。",
    ];
  }
  const effective = scale === "庄重" || scale === "亲密" ? scale : "含蓄";
  return [
    `内容尺度：${effective}。${SCALE_DIRECTIVES[effective]}`,
    `- ${SCALE_HARD_LINES[0]}`,
    `- ${SCALE_HARD_LINES[1]}`,
    "不写露骨性描写。",
    "动作与心理活动遵守同一尺度。",
  ];
}
