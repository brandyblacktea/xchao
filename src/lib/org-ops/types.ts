/**
 * 组织经营操作与模块类型定义（SPEC §4.14 与委员会裁决 2026-11-08）。
 * 静态代码常量，不入库，不提供运行时动态注册。
 */

export interface OrgOpParamDef {
  name: string;
  label: string;
  type: "string" | "number" | "boolean" | "integer";
  required?: boolean;
  description?: string;
}

export interface OrgOpDefinition {
  key: string;
  label: string;
  params: OrgOpParamDef[] | Record<string, OrgOpParamDef>;
  requiredPosts: string[];
  cosign: boolean;
  resolveHost: (world: Record<string, any>, params?: Record<string, any>) => string | null;
  buildArgv: (params: Record<string, any>) => string[];
  isEnabled?: (world: Record<string, any>) => boolean | { enabled: boolean; reason?: string };
}

export interface OrgModule {
  id: string;
  name?: string;
  engineVerb: string;
  isEnabled: (world: Record<string, any>) => boolean;
  ops: OrgOpDefinition[];
  summarize: (world: Record<string, any>) => string;
  promptHint: string;
  parseArgvStrict?: (argv: string[]) => { canonicalArgv: string[]; [key: string]: any };
}
