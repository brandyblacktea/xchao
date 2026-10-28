/**
 * 供应商预设（SPEC §5.7「供应商预设与设置交互」）。
 *
 * 三条设计约束：
 *
 * 1. **品牌与协议分开记。** 「Google（Gemini）」「xAI（Grok）」是品牌，
 *    通信协议都是 `openai-compatible`。`provider.kind` 只记协议，
 *    品牌另存 `provider.preset`——不能把 Grok 当作协议名。
 * 2. **默认地址是「完整前缀」**，到版本段为止，`apiUrl()` 只在后面接
 *    `/chat/completions`、`/models`。这样 Google 那种
 *    `…/v1beta/openai` 不会被再补一层 `/v1`。
 * 3. **地址带核对日期与出处。** 这些是外部事实，会变；改了只改这一处。
 *
 * 全部地址均于 2026-10-28 按官方文档核对：
 * - Google：<https://ai.google.dev/gemini-api/docs/openai>，文中示例通篇为
 *   `base_url="https://generativelanguage.googleapis.com/v1beta/openai/"`
 * - xAI：<https://docs.x.ai/docs/api-reference>，`base_url="https://api.x.ai/v1"`
 * - 其余沿用 SPEC §5.7 原表，未改动。
 */

export interface ProviderPreset {
  /** 稳定标识，存进 `provider.preset`；自定义为空 */
  key: string;
  /** 下拉里显示的名字（品牌） */
  label: string;
  /** 通信协议。目前全部是 openai-compatible */
  kind: "openai-compatible";
  /** 完整前缀（到版本段为止）。自定义项为空串，由玩家填 */
  baseUrl: string;
  /** 一句话说明，显示在下拉旁边 */
  note?: string;
  /** 是否需要玩家自己填地址（预设为 true 时不给默认值） */
  custom?: boolean;
}

export const PRESETS: ProviderPreset[] = [
  {
    key: "openai",
    label: "OpenAI",
    kind: "openai-compatible",
    baseUrl: "https://api.openai.com",
  },
  {
    key: "deepseek",
    label: "DeepSeek",
    kind: "openai-compatible",
    baseUrl: "https://api.deepseek.com",
  },
  {
    key: "moonshot",
    label: "月之暗面（Kimi）",
    kind: "openai-compatible",
    baseUrl: "https://api.moonshot.cn",
  },
  {
    key: "zhipu",
    label: "智谱（GLM）",
    kind: "openai-compatible",
    // 路径已含版本段 v4，apiUrl 不会再补 /v1
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
  },
  {
    key: "siliconflow",
    label: "硅基流动",
    kind: "openai-compatible",
    baseUrl: "https://api.siliconflow.cn",
  },
  {
    key: "openrouter",
    label: "OpenRouter",
    kind: "openai-compatible",
    baseUrl: "https://openrouter.ai/api",
  },
  {
    key: "google",
    label: "Google（Gemini）",
    kind: "openai-compatible",
    // 官方 OpenAI 兼容入口。末尾原文档带斜杠，这里去掉——apiUrl 会去尾斜杠，
    // 两种写法拼出来一样，去掉更好读。
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    note: "Gemini 的 OpenAI 兼容入口，路径已含版本段，不会再补 /v1",
  },
  {
    key: "xai",
    label: "xAI（Grok）",
    kind: "openai-compatible",
    baseUrl: "https://api.x.ai/v1",
    note: "官方文档给出的 base_url 自带 /v1",
  },
  {
    key: "custom",
    label: "自定义（OpenAI 兼容）",
    kind: "openai-compatible",
    baseUrl: "",
    note: "填兼容 /v1/chat/completions 形状的任意端点；裸域名会自动补 /v1",
    custom: true,
  },
];

/** 按 key 取预设；不认识返回 undefined。 */
export function presetByKey(key: string | null | undefined): ProviderPreset | undefined {
  if (!key) return undefined;
  return PRESETS.find((p) => p.key === key);
}

/** 已登记的 `provider.preset` → 显示名。库里可能为空（老数据），回退到自定义。 */
export function presetLabel(key: string | null | undefined): string {
  return presetByKey(key)?.label ?? "自定义（OpenAI 兼容）";
}

/**
 * 切换供应商时要清掉的东西（R02 验收：「切换不能带入上一个供应商的 key
 * 或过期探测结果」）。
 *
 * 抽成纯函数是为了能单测——这段一错，玩家会把 A 商的 key 发给 B 商。
 */
export interface ProviderFormState {
  preset: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  /** 探测出来的模型 ID 列表 */
  probed: string[] | null;
  /** 探测结果属于哪个 provider（防止把 A 的模型列表当成 B 的） */
  probedFor: string | null;
  pickedModel: string;
}

/** 选了一个新预设之后，表单该变成什么样。 */
export function switchPreset(prev: ProviderFormState, nextKey: string): ProviderFormState {
  const preset = presetByKey(nextKey);
  return {
    ...prev,
    preset: nextKey,
    // 地址换成新预设的默认值；自定义项清空让玩家填
    baseUrl: preset?.baseUrl ?? "",
    // 名字默认跟品牌走，但玩家改过的就留着——只在原本等于旧品牌名时才替换
    name: isAutoName(prev) ? (preset?.label ?? "") : prev.name,
    // 关键：换商必须清 key 与探测结果，否则会把上一家的凭据发出去
    apiKey: "",
    probed: null,
    probedFor: null,
    pickedModel: "",
  };
}

/** 判断名字是不是「自动跟随品牌」的（没被玩家改过）。 */
function isAutoName(state: ProviderFormState): boolean {
  if (!state.name) return true;
  const old = presetByKey(state.preset);
  return Boolean(old && state.name === old.label);
}

/** 某个已保存 provider 的折叠摘要：「共 N 个，当前选中 xxx」。 */
export function listSummary(total: number, picked: string): string {
  if (total === 0) return "暂无模型";
  return `共 ${total} 个${picked ? `，当前选中 ${picked}` : ""}`;
}
