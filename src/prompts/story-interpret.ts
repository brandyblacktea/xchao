/**
 * 传口谕提示词模板（T07 切片一 · 契约 §2.2）。
 *
 * 职责：
 * 负责根据皇帝对臣工的口谕或对话台词，提炼治理事项的拟办意图、草案标题与候选指令载荷。
 * 严格只输入纯台词（动作、心声已被剥离）与可选的圣意原文补充。
 */

import { speechOnly } from "@/lib/chat/stage-directions";
import { getOrgModule } from "@/lib/org-ops/registry";
import { zonghuiModule, ZONGHUI_PROMPT_HINT } from "@/lib/org-ops/zonghui";
import type { OrgModule } from "@/lib/org-ops/types";
import { storyInterpretCosSection, type StoryInterpretContext } from "./story-interpret-context";

export interface StoryInterpretInput {
  speechText: string;
  oracleTextOverride?: string | null;
  context?: StoryInterpretContext;
}

/** SPEC §2.12 开放旨意四级档位 */
export type OpenEdictTier = "小" | "中" | "大" | "极";
export const OPEN_EDICT_TIERS: readonly OpenEdictTier[] = ["小", "中", "大", "极"] as const;

/** SPEC §2.12 开放旨意允许的模型原语集合（6 种，不含直接拒绝的 reject） */
export const OPEN_EDICT_OPS = [
  "spend",
  "adj",
  "project",
  "decree",
  "favor",
  "story",
] as const;
export type OpenEdictOpType = (typeof OPEN_EDICT_OPS)[number];

/** SPEC §2.12 开放旨意出资来源（太仓/内帑/太仓粮/总会，FORBID 含兵；选总会时以当前存档是否开启总会及引擎预览为准） */
export const OPEN_EDICT_SPEND_SOURCES = ["太仓", "内帑", "太仓粮", "总会"] as const;
export type OpenEdictSpendSource = (typeof OPEN_EDICT_SPEND_SOURCES)[number];

export interface OpenEdictOpSpend {
  op: "spend";
  src: OpenEdictSpendSource | string;
  amt?: null;
}

export interface OpenEdictOpAdj {
  op: "adj";
  key: string;
  dir: "+" | "-";
  tier: OpenEdictTier;
}

export interface OpenEdictOpProject {
  op: "project";
  name: string;
  kind?: string;
  tier: OpenEdictTier;
  done?: OpenEdictOpAdj[];
  per?: OpenEdictOpAdj[];
}

export interface OpenEdictOpDecree {
  op: "decree";
  name: string;
  tier: OpenEdictTier;
  per: OpenEdictOpAdj[];
}

export interface OpenEdictOpFavor {
  op: "favor";
  who: string;
  dir: "+" | "-";
  tier: OpenEdictTier;
}

export interface OpenEdictOpStory {
  op: "story";
}

export type OpenEdictOp =
  | OpenEdictOpSpend
  | OpenEdictOpAdj
  | OpenEdictOpProject
  | OpenEdictOpDecree
  | OpenEdictOpFavor
  | OpenEdictOpStory;

export interface OpenEdictPlan {
  title: string;
  actor?: string | null;
  ops: OpenEdictOp[];
}

export interface EdictOpenProposal {
  kind: "edict_open";
  plan: OpenEdictPlan;
}

export interface EdictActProposal {
  kind: "edict_act";
  type: "拨款" | "赏赐" | "查案";
  target: string | null;
  amount: number | string | null;
  amount_unit: "两" | "万两" | null;
  actor: string | null;
  note?: string | null;
}

export interface EdictOrgProposal {
  kind: "edict_org";
  org: string;
  op: string;
  params: Record<string, unknown>;
  note?: string | null;
  needsInput?: boolean;
}

export type StoryInterpretProposal =
  | EdictActProposal
  | EdictOpenProposal
  | EdictOrgProposal
  | null;

/**
 * 开放旨意方案中严禁出现的数值/计算字段键名（单一事实源，供提示词校验与工作流载荷构建器共用）。
 *
 * 注：`amt` 单独按原语语义处理——仅 `spend` 原语允许省略或显式 `amt: null`，
 * 任何非 null 的 `amt` 或出现在其他对象上的 `amt` 一律判定非法。
 */
export const OPEN_EDICT_FORBIDDEN_NUMERIC_KEYS: ReadonlySet<string> = new Set([
  "cost",
  "price",
  "amount",
  "need",
  "due",
  "dc",
  "upkeep",
  "val",
  "turns",
  "points",
  "silver",
  "gold",
  "money",
  "delta",
  "value",
  "rate",
  "num",
  "count",
  "数量",
  "价格",
  "金额",
  "数额",
  "花费",
]);

/** 判断对象字段是否命中开放旨意禁止的数值键（含 `amt` 语义校验）。 */
export function isForbiddenOpenEdictKey(
  parent: Record<string, unknown>,
  key: string,
  child: unknown,
): boolean {
  const lower = key.toLowerCase();
  if (OPEN_EDICT_FORBIDDEN_NUMERIC_KEYS.has(lower)) return true;
  if (lower === "amt") {
    // 仅允许 `{ op: "spend", amt: null | undefined }`；其余一切 amt 写法一律拒绝
    if (parent.op === "spend" && (child === null || child === undefined)) return false;
    return true;
  }
  return false;
}

/** 校验 edict_open 的 plan 是否严格遵守 SPEC §2.12 且无数值字段 */
export function validateOpenEdictPlan(plan: unknown): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
    return { valid: false, errors: ["plan 必须是非空对象"] };
  }
  const p = plan as Record<string, unknown>;
  if (typeof p.title !== "string" || !p.title.trim()) {
    errors.push("plan.title 必须为非空字符串");
  }
  if (p.actor !== undefined && p.actor !== null && (typeof p.actor !== "string" || !p.actor.trim())) {
    errors.push("plan.actor 若存在必须为非空字符串或 null");
  }
  if (!Array.isArray(p.ops) || p.ops.length === 0) {
    errors.push("plan.ops 必须为非空原语数组");
    return { valid: false, errors };
  }
  if (p.ops.length > 4) {
    errors.push(`plan.ops 原语条数超出上限（至多4项，收到 ${p.ops.length} 项）`);
  }

  function checkNoNumericValuesOrForbiddenKeys(val: unknown, path: string) {
    if (val === null || val === undefined) return;
    if (typeof val === "number" || typeof val === "bigint") {
      errors.push(`${path} 为数字 (${val})，违背 edict_open 纯原语与档位硬约束（严禁任何数值字段）`);
      return;
    }
    if (Array.isArray(val)) {
      val.forEach((item, idx) => checkNoNumericValuesOrForbiddenKeys(item, `${path}[${idx}]`));
      return;
    }
    if (typeof val === "object") {
      const obj = val as Record<string, unknown>;
      for (const [k, child] of Object.entries(obj)) {
        const curPath = `${path}.${k}`;
        if (isForbiddenOpenEdictKey(obj, k, child)) {
          errors.push(`${curPath} 发现禁止的数值/计算字段 '${k}'`);
        }
        checkNoNumericValuesOrForbiddenKeys(child, curPath);
      }
    }
  }

  // 递归扫描整个 plan，严禁出现任何 JSON number 或计算键
  checkNoNumericValuesOrForbiddenKeys(p, "plan");

  p.ops.forEach((item, idx) => {
    const itemPath = `plan.ops[${idx}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      errors.push(`${itemPath} 必须为原语对象`);
      return;
    }
    const opObj = item as Record<string, unknown>;
    const op = opObj.op;
    if (typeof op !== "string" || !OPEN_EDICT_OPS.includes(op as OpenEdictOpType)) {
      if (op === "reject") {
        errors.push(`${itemPath} reject 不属于可执行原语集合，不可作为 plan.ops，违背不硬凑 plan 原则`);
      } else {
        errors.push(`${itemPath} op '${String(op)}' 不在白名单 (${OPEN_EDICT_OPS.join("/")})`);
      }
      return;
    }

    switch (op) {
      case "spend": {
        if (typeof opObj.src !== "string" || !OPEN_EDICT_SPEND_SOURCES.includes(opObj.src as OpenEdictSpendSource)) {
          errors.push(`${itemPath}.src 必须为 ${OPEN_EDICT_SPEND_SOURCES.join("/")} 之一（收到 ${JSON.stringify(opObj.src)}）`);
        }
        if (opObj.amt !== undefined && opObj.amt !== null) {
          errors.push(`${itemPath}.amt 必须省略或为 null，开放旨意严禁写任何金额数值字段（不要写 amt，数额走拨款）`);
        }
        for (const k of Object.keys(opObj)) {
          if (k !== "op" && k !== "src" && k !== "amt") {
            errors.push(`${itemPath} 发现多余字段 '${k}'`);
          }
        }
        break;
      }
      case "adj": {
        validateAdjOp(opObj, itemPath);
        break;
      }
      case "favor": {
        for (const k of Object.keys(opObj)) {
          if (k !== "op" && k !== "who" && k !== "dir" && k !== "tier") {
            errors.push(`${itemPath} 发现多余字段 '${k}'`);
          }
        }
        if (typeof opObj.who !== "string" || !opObj.who.trim()) {
          errors.push(`${itemPath}.who 必须为非空大臣名或派系名`);
        }
        if (opObj.dir !== "+" && opObj.dir !== "-" && opObj.dir !== "−") {
          errors.push(`${itemPath}.dir 必须为 '+' 或 '-'`);
        }
        if (typeof opObj.tier !== "string" || !OPEN_EDICT_TIERS.includes(opObj.tier as OpenEdictTier)) {
          errors.push(`${itemPath}.tier 必须为 小/中/大/极 之一（收到 ${String(opObj.tier)}）`);
        }
        break;
      }
      case "project": {
        for (const k of Object.keys(opObj)) {
          if (k !== "op" && k !== "name" && k !== "kind" && k !== "tier" && k !== "done" && k !== "per") {
            errors.push(`${itemPath} 发现多余字段 '${k}'`);
          }
        }
        if (typeof opObj.name !== "string" || !opObj.name.trim()) {
          errors.push(`${itemPath}.name 必须为非空事项名称`);
        }
        if (typeof opObj.tier !== "string" || !OPEN_EDICT_TIERS.includes(opObj.tier as OpenEdictTier)) {
          errors.push(`${itemPath}.tier 必须为 小/中/大/极 之一（收到 ${String(opObj.tier)}）`);
        }
        if (opObj.done !== undefined) {
          if (!Array.isArray(opObj.done)) {
            errors.push(`${itemPath}.done 必须为 adj 数组`);
          } else {
            opObj.done.forEach((adjItem, adjIdx) => {
              validateAdjOp(adjItem as Record<string, unknown>, `${itemPath}.done[${adjIdx}]`);
            });
          }
        }
        if (opObj.per !== undefined) {
          if (!Array.isArray(opObj.per)) {
            errors.push(`${itemPath}.per 必须为 adj 数组`);
          } else {
            opObj.per.forEach((adjItem, adjIdx) => {
              validateAdjOp(adjItem as Record<string, unknown>, `${itemPath}.per[${adjIdx}]`);
            });
          }
        }
        break;
      }
      case "decree": {
        for (const k of Object.keys(opObj)) {
          if (k !== "op" && k !== "name" && k !== "tier" && k !== "per") {
            errors.push(`${itemPath} 发现多余字段 '${k}'`);
          }
        }
        if (typeof opObj.name !== "string" || !opObj.name.trim()) {
          errors.push(`${itemPath}.name 必须为非空政令名称`);
        }
        if (typeof opObj.tier !== "string" || !OPEN_EDICT_TIERS.includes(opObj.tier as OpenEdictTier)) {
          errors.push(`${itemPath}.tier 必须为 小/中/大/极 之一（收到 ${String(opObj.tier)}）`);
        }
        if (!Array.isArray(opObj.per) || opObj.per.length === 0) {
          errors.push(`${itemPath}.per 必须为非空每旬效果 adj 数组`);
        } else {
          opObj.per.forEach((adjItem, adjIdx) => {
            validateAdjOp(adjItem as Record<string, unknown>, `${itemPath}.per[${adjIdx}]`);
          });
        }
        break;
      }
      case "story": {
        for (const k of Object.keys(opObj)) {
          if (k !== "op") {
            errors.push(`${itemPath} 发现多余字段 '${k}'`);
          }
        }
        break;
      }
    }
  });

  function validateAdjOp(adjObj: Record<string, unknown>, path: string) {
    if (!adjObj || typeof adjObj !== "object" || Array.isArray(adjObj)) {
      errors.push(`${path} 必须为 adj 对象`);
      return;
    }
    for (const k of Object.keys(adjObj)) {
      if (k !== "op" && k !== "key" && k !== "dir" && k !== "tier") {
        errors.push(`${path} 发现多余字段 '${k}'`);
      }
    }
    if (adjObj.op !== "adj") {
      errors.push(`${path}.op 必须为 'adj'`);
    }
    if (typeof adjObj.key !== "string" || !adjObj.key.trim()) {
      errors.push(`${path}.key 必须为非空字符串`);
    }
    if (adjObj.dir !== "+" && adjObj.dir !== "-" && adjObj.dir !== "−") {
      errors.push(`${path}.dir 必须为 '+' 或 '-'`);
    }
    if (typeof adjObj.tier !== "string" || !OPEN_EDICT_TIERS.includes(adjObj.tier as OpenEdictTier)) {
      errors.push(`${path}.tier 必须为 小/中/大/极 之一（收到 ${String(adjObj.tier)}）`);
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * 校验 edict_org 的 proposal 是否符合组织经营契约：
 * 1. org 必须在登记表；
 * 2. op 必须是该组织的白名单 op；
 * 3. params 必须是纯对象；
 * 4. params 只能包含该 op 参数表中定义的键，严禁未知键；
 * 5. params 中的字段类型正确；
 * 6. 严禁出现 --by、load、rule、on/off、zh 等任何命令行或控制参数片段。
 */
export function validateOrgEdictProposal(proposal: unknown): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];
  if (!proposal || typeof proposal !== "object" || Array.isArray(proposal)) {
    return { valid: false, errors: ["proposal 必须是非空对象"] };
  }
  const prop = proposal as Record<string, unknown>;
  if (prop.kind !== "edict_org") {
    errors.push(`proposal.kind 必须为 'edict_org'（收到 ${String(prop.kind)}）`);
  }

  // 1. org 校验：必须在登记表
  if (typeof prop.org !== "string" || !prop.org.trim()) {
    errors.push("proposal.org 必须为非空组织标识字符串");
    return { valid: false, errors };
  }
  const org = prop.org.trim();
  const orgMod = getOrgModule(org);
  if (!orgMod) {
    errors.push(`未知的组织标识 '${org}'（未在组织登记表注册）`);
    return { valid: false, errors };
  }

  // 2. op 校验：必须是该组织的 op
  if (typeof prop.op !== "string" || !prop.op.trim()) {
    errors.push("proposal.op 必须为非空操作类型字符串");
    return { valid: false, errors };
  }
  const op = prop.op.trim();
  const opDef = orgMod.ops.find((o) => o.key === op);
  if (!opDef) {
    errors.push(`操作 '${op}' 未在组织 '${org}' 的操作白名单中（允许: ${orgMod.ops.map((o) => o.key).join("/")}）`);
    return { valid: false, errors };
  }

  // 3. params 校验：必须是纯对象
  if (!prop.params || typeof prop.params !== "object" || Array.isArray(prop.params)) {
    errors.push("proposal.params 必须为纯对象");
    return { valid: false, errors };
  }
  const params = prop.params as Record<string, unknown>;

  // 4. 封闭参数键检查：只能含该 op 参数表里的键，不含未知键
  const paramDefs = Array.isArray(opDef.params)
    ? opDef.params
    : Object.values(opDef.params);
  const allowedKeys = new Set(paramDefs.map((p) => p.name));

  for (const k of Object.keys(params)) {
    if (!allowedKeys.has(k)) {
      errors.push(`params 发现未知参数键 '${k}'（仅允许 ${Array.from(allowedKeys).join("/")}）`);
    }
  }

  // 5. 必填与类型校验
  for (const p of paramDefs) {
    const val = params[p.name];
    if (p.required) {
      if (val === undefined || val === null || (typeof val === "string" && !val.trim())) {
        errors.push(`缺少必填参数 '${p.name}'（${p.label}）`);
        continue;
      }
    }
    if (val !== undefined && val !== null) {
      if (p.type === "number") {
        if (typeof val !== "number" || isNaN(val)) {
          errors.push(`参数 '${p.name}' 类型错误：应为 number，收到 ${typeof val} (${String(val)})`);
        }
      } else if (p.type === "integer") {
        if (typeof val !== "number" || !Number.isInteger(val)) {
          errors.push(`参数 '${p.name}' 类型错误：应为 integer，收到 ${typeof val} (${String(val)})`);
        }
      } else if (p.type === "string") {
        if (typeof val !== "string") {
          errors.push(`参数 '${p.name}' 类型错误：应为 string，收到 ${typeof val}`);
        }
      } else if (p.type === "boolean") {
        if (typeof val !== "boolean") {
          errors.push(`参数 '${p.name}' 类型错误：应为 boolean，收到 ${typeof val}`);
        }
      }
    }
  }

  // 6. 命令行片段与违规检查（不得出现 --by, load, rule, on/off, zh 等片段）
  const FORBIDDEN_FRAGMENTS = ["--by", "load", "rule", "on/off", "zh "];
  for (const [k, v] of Object.entries(params)) {
    if (typeof v === "string") {
      for (const frag of FORBIDDEN_FRAGMENTS) {
        if (v.includes(frag)) {
          errors.push(`参数 '${k}' 包含禁止的命令行片段 '${frag}'`);
        }
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * 动态根据登记表生成组织经营（如总会）操作提示词说明，
 * 避免手抄一份导致参数名、必填项与描述漂移。
 */
function orgOpsForPrompt(mod: OrgModule, context?: StoryInterpretContext) {
  const targetMod = getOrgModule(mod.id) ?? mod;
  return targetMod.ops.filter((op) => {
    if (!op.isEnabled) return true;
    const enabled = op.isEnabled(context ?? {});
    return typeof enabled === "boolean" ? enabled : enabled.enabled;
  });
}

export function buildOrgOpsPromptSection(
  mod: OrgModule = zonghuiModule,
  context?: StoryInterpretContext,
): string {
  const targetMod = getOrgModule(mod.id) ?? mod;
  const lines: string[] = [
    `【${targetMod.name ?? targetMod.id}经营（${targetMod.id}）提示】${targetMod.promptHint}`,
    "操作列表与封闭参数表（op 与 params 必须严格遵循以下定义，严禁自造未知字段）：",
  ];
  for (const op of orgOpsForPrompt(targetMod, context)) {
    const paramDefs = Array.isArray(op.params)
      ? op.params
      : Object.values(op.params);
    const paramDescs = paramDefs.map((p) => {
      const req = p.required ? "必填" : "选填";
      return `${p.name}（${p.label}，${p.type}，${req}${p.description ? `：${p.description}` : ""}）`;
    });
    lines.push(`- ${op.key}（${op.label}）：params 为 { ${paramDescs.join(", ")} }`);
  }
  return lines.join("\n");
}

/** 校验 proposal 是否符合 edict_act、edict_open、edict_org 或 null 契约 */
export function validateStoryInterpretProposal(proposal: unknown): {
  valid: boolean;
  kind: "edict_act" | "edict_open" | "edict_org" | "null" | "invalid";
  errors: string[];
} {
  if (proposal === null || proposal === undefined) {
    return { valid: true, kind: "null", errors: [] };
  }
  if (typeof proposal !== "object" || Array.isArray(proposal)) {
    return { valid: false, kind: "invalid", errors: ["proposal 必须是对象或 null"] };
  }
  const prop = proposal as Record<string, unknown>;
  const kind = prop.kind;
  if (kind === "edict_act") {
    const errors: string[] = [];
    const ALLOWED_ACT_TYPES = ["拨款", "赏赐", "查案"];
    if (typeof prop.type !== "string" || !ALLOWED_ACT_TYPES.includes(prop.type)) {
      errors.push(`edict_act type 必须是 拨款/赏赐/查案 之一（收到 ${String(prop.type)}）`);
    }
    return { valid: errors.length === 0, kind: "edict_act", errors };
  }
  if (kind === "edict_open") {
    const planRes = validateOpenEdictPlan(prop.plan);
    return {
      valid: planRes.valid,
      kind: planRes.valid ? "edict_open" : "invalid",
      errors: planRes.errors,
    };
  }
  if (kind === "edict_org") {
    const orgRes = validateOrgEdictProposal(prop);
    return {
      valid: orgRes.valid,
      kind: orgRes.valid ? "edict_org" : "invalid",
      errors: orgRes.errors,
    };
  }
  return {
    valid: false,
    kind: "invalid",
    errors: [`未知的 proposal.kind: '${String(kind)}'`],
  };
}

export const STORY_INTERPRET_SYS =
  "你是X朝翰林院拟旨官（内阁中书舍人）。负责根据皇帝对臣工的口谕或对话台词，提炼治理事项的拟办意图、草案标题与候选指令载荷。必须严格输出且只输出一个合法的 JSON 对象，不输出任何多余字符、解释或 Markdown 代码块标记。";

export function storyInterpretUser(input: StoryInterpretInput): string {
  const allowedOps = orgOpsForPrompt(zonghuiModule, input.context).map((op) => op.key).join("/");
  const lines: string[] = [
    `【口谕台词（唯一对话事实来源）】${input.speechText}`,
  ];
  if (input.oracleTextOverride && input.oracleTextOverride.trim()) {
    lines.push(`【圣意原文/补充说明】${input.oracleTextOverride.trim()}`);
  }
  lines.push(
    buildOrgOpsPromptSection(zonghuiModule, input.context),
    storyInterpretCosSection(input.context),
    "【输出格式】严格 JSON 格式：",
    JSON.stringify(
      {
        title: "草案标题（15字以内简明概括，如：查勘河工银两谕、整饬京营兵备奏办、设立浙江长期政令等）",
        detectedIntentType: "oral_edict 或其他业务意图类别（如：appointment, censure, tax, border 等）",
        actionPayload: {
          summary: "治理事项具体内容摘要或执行要点",
          target: "涉及的角色、部门或地区（若无则填 null）",
          details: "拟办具体建议或条款",
          proposal: {
            kind: "edict_act（台词/决议明确要求拨款/赏赐/查案时）或 edict_open（非拨款/赏赐/查案的政策如政令/工程/好恶/剧情时）或 edict_org（口谕/决议属于总会经营如注资/置产/卖股/招租/在拍张榜时）或 null（决议含糊/违铁律/白得之利/世外之事时）",
            type: "拨款/赏赐/查案（只能是这三类之一；无法确定则填 null；仅 edict_act）",
            target: "执行对象：人名或机构（必须台词中明确出现；否则填 null，不得推断；仅 edict_act）",
            amount: "银两数额：JSON 数字或纯数字字符串（必须台词中明确出现；否则填 null，不得推断；仅 edict_act）",
            amount_unit: "金额单位：只能是 '两' 或 '万两'（必须与 amount 同时给出；台词未说明单位或单位有歧义时填 null，不得推断；仅 edict_act）",
            actor: "主办大臣姓名（仅当台词明确点名经办人时填；否则填 null，不得推断；仅 edict_act）",
            note: "备注（没有则填 null）",
            plan: {
              title: "开放旨意题名（16字以内简明概括，如：设立浙江长期政令、开海通商谕等；仅 edict_open）",
              actor: "主办大臣姓名（仅当台词明确点名经办人时填；未点名则省略或填 null，不得推断自造；仅 edict_open）",
              ops: [
                "原语列表（至多4项；原语集仅限 SPEC §2.12：spend/adj/project/decree/favor/story；档位仅限：小/中/大/极；仅 edict_open）",
                "硬约束：只给原语与档位，不写任何数值、价格、金额字段！",
                "spend: { op: 'spend', src: '太仓/内帑/太仓粮/总会' }（不要写 amt，数额走拨款；选总会时以当前存档是否开启总会及引擎预览为准）",
                "adj: { op: 'adj', key: '民心:省/税:省/人口:省/存粮:省/势:派/忠:人/好:人/北虏/倭寇/党争', dir: '+/-', tier: '小/中/大/极' }",
                "project: { op: 'project', name: '工程/事项名', kind?: '工程/礼仪/新政/外交/廷议', tier: '小/中/大/极', done?: [adj], per?: [adj] }",
                "decree: { op: 'decree', name: '政令名', tier: '小/中/大/极', per: [adj] }",
                "favor: { op: 'favor', who: '大臣姓名或派系', dir: '+/-', tier: '小/中/大/极' }",
                "story: { op: 'story' }",
              ],
            },
            org: "组织标识：'zonghui'（仅 edict_org）",
            op: `操作类型：${allowedOps} 之一（仅 edict_org）`,
            params: {
              "...": "操作参数对象（仅 edict_org：字段名与类型严格遵循总会经营参数定义；数值只能来自玩家原话，严禁自造；缺项填 null）",
            },
          },
        },
      },
      null,
      2,
    ),
    "【要求】",
    "1. 必须输出合法 JSON 对象，包含 title（字符串）、detectedIntentType（字符串）和 actionPayload（对象）。",
    "2. 标题（title）务必精炼通达，概括圣意或决议要点。",
    "3. 意图类型（detectedIntentType）若无明确其它特定归属，请使用 'oral_edict'。",
    "4. 绝不凭空捏造未提及的银两、粮草或虚构人物；不确定的参数留空或在 summary 中简要说明。",
    "5. actionPayload.proposal 是供服务端确定性构建可执行命令的结构化提案，按台词/决议类型严格分流：",
    "   - 【拨款/赏赐/查案】：拨款/赏赐/查案仍走原 edict_act。kind 必须为 'edict_act'；type 只能是 拨款/赏赐/查案 之一或 null；target、amount、amount_unit、actor 只填台词中已明确出现的信息。",
    "   - 【总会经营（注资/竞拍置产/卖股/招租/在拍张榜）】：当口谕/决议属于总会经营时，输出 edict_org：actionPayload.proposal = { kind: 'edict_org', org: 'zonghui', op, params }。",
    "   - 【非拨款/赏赐/查案且非总会经营的朝廷政策】：在决议不属于 拨款/赏赐/查案 且非总会经营时可以给开放旨意：actionPayload.proposal = { kind: 'edict_open', plan: { title, actor?, ops: [...] } }。",
    "   - 【决议含糊、违铁律、白得之利、世外之事】：决议含糊、违铁律、白得之利、世外之事时不要硬凑 plan 或 proposal，输出文字草稿并不带 proposal（proposal 填 null）。",
    "6. **edict_open 严格无数字与原语硬约束**：",
    "   - 原语集合只用 SPEC §2.12 的 spend/adj/project/decree/favor/story（档位用 小/中/大/极）。单道旨意原语上限至多 4 项（ops 长度 ≤ 4）。",
    "   - 硬约束：只给原语与档位，不写任何数值、价格、金额字段！严禁输出 cost, price, need, due, dc, upkeep, val, turns, points 等数值字段，所有具体数值全由程序按价目表计算决定。",
    "   - 原语规则：",
    "     * spend：出钱粮，{ op: 'spend', src: '太仓/内帑/太仓粮/总会' }。src 只能是 太仓/内帑/太仓粮/总会 之一；选总会时以当前存档是否开启总会及引擎预览为准，不得改写为普通拨款或擅自改扣太仓；不要写 amt，数额走拨款！严禁自造或填写任何金额数值！",
    "     * adj：一次性调某项，{ op: 'adj', key, dir: '+/-', tier: '小/中/大/极' }。key 白名单为 民心:省/税:省/人口:省/存粮:省/势:派系/忠:人/好:人/北虏/倭寇/党争。严禁写任何数值！",
    "     * project：多旬事项，{ op: 'project', name, kind?, tier: '小/中/大/极', done?: adj[], per?: adj[] }。kind 缺省为工程（可选 礼仪/新政/外交/廷议）。done 为告成效果 adj 列表，per 为在建期每旬代价 adj 列表。严禁写需银 need 或工期 due 等数值！",
    "     * decree：长期政令，{ op: 'decree', name, tier: '小/中/大/极', per: adj[] }。per 为每旬效果 adj 列表。严禁写维持费 upkeep 或期限 turns 等数值！",
    "     * favor：人事派系好恶，{ op: 'favor', who, dir: '+/-', tier: '小/中/大/极' }。who 为大臣名或派系名。严禁写任何数值！",
    "     * story：纯礼仪/剧情事项，{ op: 'story' }，纯剧情无实利。",
    "   - plan.actor 为主办大臣姓名，仅当台词/决议明确点名经办人时填；未点名经办人时省略或填 null，不得推断自造。",
    "7. **含糊、违铁律、白得之利、世外之事硬禁令**：",
    "   - 决议含糊（语义不清、泛泛交待、如「卿看着办」「便宜行事」「各司其职」）：不要硬凑 plan，输出文字草稿并不带 proposal（proposal 填 null）。",
    "   - 违铁律（如太仓入总会、总会印钞、总会即刻分红、户部查总会账等违反总会账本铁律之事）：不要硬凑 plan，输出文字草稿并不带 proposal（proposal 填 null）。",
    "   - 白得之利（声称不费分文、无需代价凭空获利、凭空变出巨额金银粮草）：不要硬凑 plan，输出文字草稿并不带 proposal（proposal 填 null）。",
    "   - 世外之事（长生、修仙、成仙、炼丹、呼风唤雨、起死回生、通神等世外荒诞之事）：不要硬凑 plan，输出文字草稿并不带 proposal（proposal 填 null）。",
    "8. **edict_act 严格不猜规则（保留）**：",
    "   - **台词没有出现的金额、人物、机构一律填 null，绝不推断、绝不猜测、绝不补默认值**（例如不得默认内帑/太仓，不得凭常识补人物或金额）；若无法确定动作类型与参数，整个 proposal 填 null。",
    "   - 金额必须同时给出 amount 与 amount_unit：amount_unit 只能是 '两' 或 '万两'。台词只说「赏银」「拨款」而没带单位、或单位有歧义（如只说「万」）时，amount_unit 填 null，**不得把「赏银」自行推断为万两**；服务端会要求玩家补单位，不猜。",
    "   - actor 只在台词明确点名经办大臣时填姓名；主语是皇帝本人或未点名经办人时一律填 null，不得推断。拨款、查案的 actor 由服务端要求必填；赏赐可以缺省（缺省时由引擎按出处默认，不得自行补人名）。",
    "9. **edict_org 总会经营提案硬约束**：",
    `   - 操作白名单：op 仅限 ${allowedOps}；params 必须为纯对象且字段名严格来自总会操作参数表，严禁出现未知键！`,
    "   - 数值只能来自玩家原话：注资数额、竞拍数额、卖股股数与价银、底租、分成、租期等数值必须且只能来自玩家原话，原话未说明的数额绝对不得推测自造！若缺少必填数值或参数，输出文字草稿并不带 proposal（proposal 填 null）或在 details 中说明缺项。",
    "   - 资产与工程编号只能照抄：资产编号（如 Z01）、在拍编号（如 Q01）必须严格照抄玩家原话或已有上下文出现的值，绝对不得自行编造或猜测。",
    "   - 严禁任何命令行片段：严禁在输出中包含 '--by'、'load'、'rule'、'on/off'、'zh ' 等任何命令行片段（'--by' 服务端会自动固定补全，其他命令绝不开放）。",
    "   - 违铁律与含糊：凭空生银（凭空得银、无本获利）、太仓入总会（违背太仓银绝不入总会铁律）、先分红（总会未年结不可即刻分红）、户部查总会账等违反总会账本铁律之事，或语义含糊（如「把总会好好打理」），一律输出 proposal: null 并在文字草稿中给出可读原因。",
    "   - 提案边界明确：朝廷拨款/赏赐/查案走 edict_act；从总会银库出的朝廷事务走 edict_open（spend.src='总会'，以当前存档是否开启总会及引擎预览为准），不得混入 edict_org，也不得擅自改走普通拨款或太仓；仅登记表列出的总会内部经营才走 edict_org；商号入股/撤资须满足上文商号识别规则，不得混同总会自身卖股 sell。",
  );
  return lines.join("\n");
}

export function buildStoryInterpretPrompt(input: StoryInterpretInput): {
  system: string;
  user: string;
} {
  return { system: STORY_INTERPRET_SYS, user: storyInterpretUser(input) };
}

/*
 * T07 第三切片 P1：整段召见成谕（SPEC §4.9 / 决策_传口谕召见成谕与拟旨状态）。
 *
 * 本文件只提供提示词；取消息、去重、落库、走 workflow 的生产逻辑由 A 实现。
 * 触发策略沿用 T11 7.3 裁决：只在玩家点「传口谕」显式入口时调用，
 * 普通聊天、导演旁白、会议材料都不进入本 prompt。
 */

/** 单条模式（与现方案 A 兼容） / 整段召见模式。 */
export type StoryInterpretMode = "single_message" | "summon";

export interface StoryInterpretTurn {
  /** 玩家或角色；顺序即召见内的发生顺序 */
  role: "player" | "character";
  /** 角色发言的显示名；玩家发言忽略（统一显示为「皇上」） */
  speaker?: string | null;
  /** 原始消息正文；提示词会再执行 speechOnly，动作/心声不会进入模型输入 */
  body: string;
}

export interface SummonStoryInterpretInput {
  mode: "summon";
  context?: StoryInterpretContext;
  /** 同一 conversation + summonNo 下的已完成消息，按时间顺序 */
  turns: StoryInterpretTurn[];
}

/**
 * 整段召见的 system。与单条 system 分开，避免把「一条台词」的语义
 * 误用于多轮摘要；输出 schema 由 `src/lib/workflow/story-interpret-schema.ts` 校验。
 */
export const STORY_INTERPRET_SUMMON_SYS =
  "你是X朝翰林院拟旨官（内阁中书舍人）。现在拿到的是同一场召见（同一 summonNo）内、按时间顺序排列的多轮皇上与臣工台词，"
  + "其中动作与心理活动已被剔除。请结合这些台词归纳出皇上本场真正要办的『要办之事』，并给出治理草稿候选。"
  + "你只输出一个合法 JSON 对象，不输出解释、Markdown 代码块或任何多余字符。";

/** 把一条召见消息压成「说话人：纯台词」；动作/心声由 speechOnly 去掉。 */
function formatSummonTurn(turn: StoryInterpretTurn): string {
  const speech = speechOnly(typeof turn.body === "string" ? turn.body : "").trim();
  const label = turn.role === "player" ? "皇上" : (turn.speaker?.trim() || "角色");
  return `${label}：${speech}`;
}

/** 整段召见的 user：多轮台词 + 严格输出 schema + fail closed 规则。 */
export function summonStoryInterpretUser(input: SummonStoryInterpretInput): string {
  const allowedOps = orgOpsForPrompt(zonghuiModule, input.context).map((op) => op.key).join("/");
  const turns = Array.isArray(input.turns) ? input.turns : [];
  const formatted = turns
    .map((turn) => formatSummonTurn(turn))
    .filter((line) => !line.endsWith("："));
  const lines: string[] = [
    "【整段召见（同一 summonNo，时间顺序；只含台词，动作/心声不参与抽取）】",
    formatted.length > 0 ? formatted.join("\n") : "（本段没有可抽取的台词）",
    "【任务】",
    "1. 从整段召见中归纳皇上本场要办的具体事项；`oracleText` 应让读者看懂『办什么、办谁、办多少』，而不是只复述某一句短话。",
    "2. 只有台词里明确出现、且能归入具体交办的内容才可写入；不得把「遵旨」「去办」「知道了」等空泛回应当成交办。",
    "3. 如果没有可辨认的具体交办：输出 `sufficient: false`，`title`/`oracleText` 为空字符串，`actionPayload` 为 null，不创建草稿。不要为了凑一条而虚构事项。",
    "4. 只使用上面这一整段召见的台词；不使用其他召见段、其他会话、会议材料、导演旁白、角色心声或动作。",
    buildOrgOpsPromptSection(zonghuiModule, input.context),
    storyInterpretCosSection(input.context),
    "【输出格式】严格 JSON（只有这些键）：",
    JSON.stringify(
      {
        sufficient: "boolean：是否有可辨认的具体交办；false 时 title/oracleText 为空串、actionPayload 为 null",
        title: "字符串：草案标题，15 字以内；sufficient=false 时为空串",
        oracleText: "字符串：归纳后的口谕/交办要点；sufficient=false 时为空串",
        intentType: "字符串：业务意图类别，缺省用 'oral_edict'（如 appointment/censure/tax/border/relief 等）",
        actionPayload: {
          summary: "交办事项摘要",
          target: "涉及角色、部门或地区；未明确写 null",
          details: "拟办具体建议或条款",
          proposal: {
            kind: "edict_act（台词明确要求拨款/赏赐/查案时）或 edict_open（非拨款/赏赐/查案的政策时）或 edict_org（总会经营如注资/置产/卖股/招租/在拍张榜时）或 null（含糊/违铁律/白得之利/世外之事时）",
            type: "拨款/赏赐/查案 之一或 null（仅 edict_act）",
            target: "台词明确出现的人名/机构；否则 null（仅 edict_act）",
            amount: "台词明确出现的金额（JSON 数字或纯数字字符串）；否则 null（仅 edict_act）",
            amount_unit: "只能是 '两' 或 '万两'；否则 null（仅 edict_act）",
            actor: "台词明确点名的经办人；否则 null（仅 edict_act）",
            note: "备注；没有则 null",
            plan: {
              title: "开放旨意题名（仅 edict_open）",
              actor: "台词明确点名的经办人；否则省略或 null",
              ops: [
                "原语列表（仅限 SPEC §2.12：spend/adj/project/decree/favor/story，spend.src 仅限 太仓/内帑/太仓粮/总会，档位仅限 小/中/大/极；严禁写任何数值、价格、金额字段）",
              ],
            },
            org: "组织标识：'zonghui'（仅 edict_org）",
            op: `操作类型：${allowedOps} 之一（仅 edict_org）`,
            params: {
              "...": "操作参数对象（仅 edict_org：字段名严格见总会经营参数表；数值只能来自玩家原话，严禁自造；缺项填 null）",
            },
          },
        },
      },
      null,
      2,
    ),
    "【硬性要求】",
    "1. `sufficient` 必须是布尔值；`sufficient=true` 时 `title` 非空且不超过 80 字、`oracleText` 非空且不超过 1000 字、`actionPayload` 必须是对象。",
    "2. `sufficient=false` 时 `actionPayload` 必须是 null；此时服务端不会建草稿，这是正确的 fail closed。",
    "3. 不得补造未出现的金额、人物、机构、日期、职责或事件；台词没写清的单位/参数只填 null，不猜默认值。",
    `4. 提案 proposal 分流与硬约束：拨款/赏赐/查案仍走原 edict_act；总会经营事项（注资/竞拍置产/卖股/招租/在拍张榜）走 edict_org（op 仅限 ${allowedOps}，params 纯对象且不含未知键，数值与资产编号严格来自原话不得自造，缺项或含糊/违铁律输出 proposal: null，不得出现命令行片段）；商号入股/撤资另外须满足上文商号识别规则；非拨款/赏赐/查案且非总会经营的朝廷政策走 edict_open（原语集合只用 SPEC §2.12 的 spend/adj/project/decree/favor/story，档位用 小/中/大/极；硬约束：只给原语与档位，不写任何数值、价格、金额字段；spend 的 src 仅限 太仓/内帑/太仓粮/总会（选总会时以当前存档是否开启总会及引擎预览为准，不得改作拨款或换成太仓），且不要写 amt，数额走拨款）；决议含糊、违铁律、白得之利、世外之事时不要硬凑 plan，输出文字草稿并不带 proposal（proposal 填 null）。`,
    "5. 建议只是意见，不替皇上决定、不声称已执行、不改任何数值或回合；正式动作仍由服务端校验与审批。",
    "6. 严格输出 JSON 对象；不要输出 Markdown 代码块、解释、注释或额外键。",
  ];
  return lines.join("\n");
}

export function buildSummonStoryInterpretPrompt(input: SummonStoryInterpretInput): {
  system: string;
  user: string;
} {
  return { system: STORY_INTERPRET_SUMMON_SYS, user: summonStoryInterpretUser(input) };
}

/** 单条模式的显式别名：行为与 `buildStoryInterpretPrompt` 完全一致，便于 A 按 mode 分派。 */
export function buildSingleMessageStoryInterpretPrompt(input: StoryInterpretInput): {
  system: string;
  user: string;
} {
  return buildStoryInterpretPrompt(input);
}


/** 按 mode 分派的统一入口：A 只传 mode 即可，不用自己分支。 */
export type StoryInterpretPromptInput =
  | ({ mode: "single_message" } & StoryInterpretInput)
  | SummonStoryInterpretInput;

export function buildStoryInterpretPromptForMode(input: StoryInterpretPromptInput): {
  system: string;
  user: string;
} {
  return input.mode === "summon"
    ? buildSummonStoryInterpretPrompt(input)
    : buildSingleMessageStoryInterpretPrompt(input);
}
