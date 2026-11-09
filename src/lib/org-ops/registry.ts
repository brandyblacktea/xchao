/**
 * 组织经营模块登记表（SPEC §4.14 与委员会裁决 2026-11-08）。
 *
 * 契约：
 * 1. 静态代码常量，不入库，不提供运行时外部动态注册；
 * 2. 新增组织 = 增加一个模块文件并在登记表里引入，底座核心流程零改动；
 * 3. 提供 registerOrgModuleForTest 仅供单元测试验证扩展性契约。
 */

import type { OrgModule } from "./types";
import { zonghuiModule } from "./zonghui";

export const STATIC_ORG_MODULES: Record<string, OrgModule> = {
  zonghui: zonghuiModule,
};

// 内存注册表（测试可临时添加假组织，运行结束清理）
const activeModules: Map<string, OrgModule> = new Map(
  Object.entries(STATIC_ORG_MODULES),
);

/**
 * 按组织标识获取组织模块。
 */
export function getOrgModule(id: string): OrgModule | undefined {
  return activeModules.get(id);
}

/**
 * 按引擎动词（如 "zh"）查找对应的组织模块。
 */
export function findOrgModuleByVerb(verb: string): OrgModule | undefined {
  for (const mod of activeModules.values()) {
    if (mod.engineVerb === verb) return mod;
  }
  return undefined;
}

/**
 * 获取所有已登记的组织模块列表。
 */
export function listOrgModules(): OrgModule[] {
  return Array.from(activeModules.values());
}

/**
 * 测试专用辅助函数：临时注册一个组织模块并返回注销函数。
 */
export function registerOrgModuleForTest(mod: OrgModule): () => void {
  activeModules.set(mod.id, mod);
  return () => {
    activeModules.delete(mod.id);
  };
}
