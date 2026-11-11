/**
 * 组织经营客户端安全显示标签模块（SPEC §4.14 与委员会裁决 2026-11-08）。
 *
 * 契约：
 * 1. 纯数据与纯函数，客户端安全，严禁引入服务端/引擎校验代码；
 * 2. 作为组织名称与操作 label 的单一来源（SSOT），供前端 UI 与服务端登记表共用；
 * 3. 支持测试临时注册假组织标签（用于测试扩展性契约）。
 */

export interface OrgLabelDef {
  id: string;
  name: string;
  engineVerb?: string;
  ops: Record<string, string>; // op key -> label
}

export const ZONGHUI_ORG_NAME = "总会";

export const ZONGHUI_OP_LABELS = {
  inject: "注资",
  bid: "竞拍置产",
  sell: "卖股",
  lease: "招租",
  post: "在拍张榜",
  co_invest: "投资商号",
  co_divest: "撤资",
} as const;

export const STATIC_ORG_LABELS: Record<string, OrgLabelDef> = {
  zonghui: {
    id: "zonghui",
    name: ZONGHUI_ORG_NAME,
    engineVerb: "zh",
    ops: ZONGHUI_OP_LABELS,
  },
};

// 内存注册表（测试可临时添加假组织标签，运行结束清理）
const activeOrgLabels: Map<string, OrgLabelDef> = new Map(
  Object.entries(STATIC_ORG_LABELS),
);

/**
 * 按组织标识获取组织显示标签定义。
 */
export function getOrgLabelDef(orgId: string): OrgLabelDef | undefined {
  return activeOrgLabels.get(orgId);
}

/**
 * 获取组织名称。
 */
export function getOrgName(orgId: string): string | undefined {
  return activeOrgLabels.get(orgId)?.name;
}

/**
 * 获取指定组织下某操作的显示名称。
 */
export function getOrgOpLabel(orgId: string, opKey: string): string | undefined {
  return activeOrgLabels.get(orgId)?.ops[opKey];
}

/**
 * 按引擎动词查找对应的组织显示标签定义。
 */
export function findOrgLabelByVerb(verb: string): OrgLabelDef | undefined {
  for (const def of activeOrgLabels.values()) {
    if (def.engineVerb === verb) return def;
  }
  return undefined;
}

/**
 * 列出所有已注册的组织显示标签定义。
 */
export function listOrgLabels(): OrgLabelDef[] {
  return Array.from(activeOrgLabels.values());
}

/**
 * 测试专用辅助函数：临时注册一个假组织标签定义并返回注销函数。
 */
export function registerOrgLabelForTest(def: OrgLabelDef): () => void {
  activeOrgLabels.set(def.id, def);
  return () => {
    activeOrgLabels.delete(def.id);
  };
}
