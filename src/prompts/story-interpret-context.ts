/** 口谕识别只需要商号编号与名称；不得把估值、持股等数字交给模型补参数。 */
export interface StoryInterpretContext {
  cos: { list: { id: string; name: string }[] } | null;
}

/** 从当前存档提取白名单字段；保留同名记录，让模型看到歧义而非任选一家。 */
export function projectStoryInterpretContext(world: unknown): StoryInterpretContext {
  if (!world || typeof world !== "object" || Array.isArray(world)) return { cos: null };
  const cos = (world as Record<string, unknown>).cos;
  if (!cos || typeof cos !== "object" || Array.isArray(cos)) return { cos: null };
  const list = (cos as Record<string, unknown>).list;
  return {
    cos: {
      list: (Array.isArray(list) ? list : []).flatMap((entry: unknown) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
        const { id, name } = entry as Record<string, unknown>;
        return typeof id === "string" && id.trim() && typeof name === "string" && name.trim()
          ? [{ id, name }]
          : [];
      }),
    },
  };
}

/** 名册只用于名称到编号的对应，不是玩家命令或股数的来源。 */
export function storyInterpretCosSection(context?: StoryInterpretContext): string {
  if (!context?.cos) {
    return "商号名册未开启：禁止输出 co_invest、co_divest；涉及商号入股或撤资时，proposal 必须为 null。";
  }
  return [
    "【当前存档商号名称对应表（只含编号与名称）】",
    JSON.stringify(context.cos.list.map(({ id, name }) => ({ id, name }))),
    "【商号入股与撤资识别规则】",
    "只有玩家明确下令入股或撤资、明确说出哪家商号及多少股时，才输出 actionPayload.proposal = { kind: 'edict_org', org: 'zonghui', op: 'co_invest' 或 'co_divest', params: { coId, pct } }；入股对应 co_invest，撤资对应 co_divest。",
    "coId 只能取上表唯一对应的编号；玩家报商号名称时，须与上表名称明确且唯一对应。名称对不上、或对上多家时，不得猜测，proposal 必须为 null；不得凭简称、近似名称或常识任选一家。玩家直接报编号时也须在上表唯一存在，名称与编号冲突时输出 proposal: null。",
    "pct 表示百分比股数，必须且只能来自玩家原话（如百分之十、一成均为 10）；没说股数时输出 proposal: null，不得补默认值，不得从臣工建议、持股、估值或其他上下文补造股数；「撤资全部」「入些股」也不得换算成自造数字。",
    "只是打听、闲聊、假设、征询建议或说得含糊（即使提到商号与股数），均输出 proposal: null，不得改走 edict_open 或 sell 来代替商号入股/撤资。",
    "明确给出的股数原样提取，不擅自截断或改成范围内的值；股数越界由服务端校验拒绝。提案不表示已经投资或撤资。",
  ].join("\n");
}
