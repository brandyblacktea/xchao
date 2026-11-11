/**
 * 总会（zonghui）组织经营模块实现（SPEC §4.14 与委员会裁决 2026-11-08）。
 * 静态代码常量，不入库，不提供运行时动态注册。
 */

import {
  parseZhArgvStrict,
  ZH_FIXED_BY,
  ZH_VALID_KINDS,
  ZH_VALID_PROVS,
} from "@/engine-client/argv-whitelist";
import { ZONGHUI_ORG_NAME, ZONGHUI_OP_LABELS } from "./labels";
import type { OrgModule, OrgOpDefinition } from "./types";

export const ZONGHUI_PROMPT_HINT =
  "总会经营事项由后宫成员主办：注资 inject（数额）、竞拍置产 bid（名称、数额、省名、类型、是否张榜）、卖股 sell（股数、价银、认购人）、招租 lease（资产编号、底租、分成、承租人、租期）、在拍张榜 post（在拍编号）。";

/**
 * 查阅名册任职官员（与 zonghui.py:holder 保持一致）。
 */
export function findRosterHolder(
  world: Record<string, any>,
  options: { post?: string; fen?: string },
): string | null {
  if (!world || typeof world !== "object") return null;
  const roster = Array.isArray(world.roster) ? world.roster : null;
  if (roster) {
    for (const r of roster) {
      if (!r || typeof r !== "object") continue;
      if (options.post && r.post === options.post) return r.name;
      if (options.fen && typeof r.fen === "string" && r.fen.includes(options.fen)) return r.name;
    }
    return null;
  }
  // 存档无 roster 时（未 materialize）按默认名册
  if (options.fen === "CIO" || options.fen === "看地") return "林知夏";
  if (options.fen === "COO") return "沈知微";
  if (options.fen === "总裁") return "苏婉诗";
  return null;
}

/**
 * 总会大额加签人（与 zonghui.py:cosigner 保持一致，无名册时默认苏婉诗）。
 */
export function findZonghuiCosigner(world: Record<string, any>): string | null {
  return findRosterHolder(world, { fen: "总裁" }) ?? "苏婉诗";
}

export const zonghuiOps: OrgOpDefinition[] = [
  {
    key: "inject",
    label: ZONGHUI_OP_LABELS.inject,
    params: [
      {
        name: "amount",
        label: "注资数额",
        type: "number",
        required: true,
        description: "注资银两数额（万两，0.1–100000）",
      },
    ],
    requiredPosts: [],
    cosign: false,
    resolveHost: () => null,
    buildArgv: (params) => [
      "zh",
      "inject",
      String(params.amount),
    ],
  },
  {
    key: "bid",
    label: ZONGHUI_OP_LABELS.bid,
    params: [
      {
        name: "name",
        label: "置产名称",
        type: "string",
        required: true,
        description: "置产名称（限 12 字）",
      },
      {
        name: "need",
        label: "竞拍数额",
        type: "number",
        required: true,
        description: "竞拍所需数额（万两，0.5–10000）",
      },
      {
        name: "prov",
        label: "所在省份",
        type: "string",
        required: false,
        description: `省名（${ZH_VALID_PROVS.join("/")}，默认北直隶）`,
      },
      {
        name: "kind",
        label: "资产类别",
        type: "string",
        required: false,
        description: `类型（${ZH_VALID_KINDS.join("/")}，默认货栈）`,
      },
      {
        name: "open",
        label: "是否张榜",
        type: "boolean",
        required: false,
        description: "是否张榜（true 为明标，false 为暗标）",
      },
    ],
    requiredPosts: ["CIO"],
    cosign: true,
    resolveHost: (world) => findRosterHolder(world, { fen: "CIO" }),
    buildArgv: (params) => {
      const argv = ["zh", "bid", String(params.name), "--need", String(params.need)];
      if (params.prov) argv.push("--prov", String(params.prov));
      if (params.kind) argv.push("--kind", String(params.kind));
      if (params.open) argv.push("--open");
      return argv;
    },
  },
  {
    key: "sell",
    label: ZONGHUI_OP_LABELS.sell,
    params: [
      {
        name: "pct",
        label: "卖出股数",
        type: "number",
        required: true,
        description: "卖出股数（%，1–49）",
      },
      {
        name: "need",
        label: "价银数额",
        type: "number",
        required: true,
        description: "卖股价银（万两，0.1–100000）",
      },
      {
        name: "who",
        label: "认购人",
        type: "string",
        required: false,
        description: "认购人（限 16 字，默认外廷合投）",
      },
    ],
    requiredPosts: ["COO"],
    cosign: false,
    resolveHost: (world) => findRosterHolder(world, { fen: "COO" }),
    buildArgv: (params) => {
      const argv = ["zh", "sell", String(params.pct), "--need", String(params.need)];
      if (params.who) argv.push("--who", String(params.who));
      return argv;
    },
  },
  {
    key: "lease",
    label: ZONGHUI_OP_LABELS.lease,
    params: [
      {
        name: "assetId",
        label: "资产编号",
        type: "string",
        required: true,
        description: "资产编号（如 Z01）",
      },
      {
        name: "base",
        label: "底租",
        type: "number",
        required: false,
        description: "底租年额（万两）",
      },
      {
        name: "share",
        label: "分成比例",
        type: "number",
        required: false,
        description: "分成比例（0–0.8）",
      },
      {
        name: "who",
        label: "承租对象",
        type: "string",
        required: false,
        description: "承租对象（限 16 字，默认商行）",
      },
      {
        name: "turns",
        label: "租期旬数",
        type: "integer",
        required: false,
        description: "租期（旬数，默认 36 旬）",
      },
    ],
    requiredPosts: ["COO"],
    cosign: false,
    resolveHost: (world) => findRosterHolder(world, { fen: "COO" }),
    buildArgv: (params) => {
      const argv = ["zh", "lease", String(params.assetId)];
      if (params.base !== undefined && params.base !== null && params.base !== "") {
        argv.push("--base", String(params.base));
      }
      if (params.share !== undefined && params.share !== null && params.share !== "") {
        argv.push("--share", String(params.share));
      }
      if (params.who) argv.push("--who", String(params.who));
      if (params.turns !== undefined && params.turns !== null && params.turns !== "") {
        argv.push("--turns", String(params.turns));
      }
      return argv;
    },
  },
  {
    key: "post",
    label: ZONGHUI_OP_LABELS.post,
    params: [
      {
        name: "pipeId",
        label: "在拍编号",
        type: "string",
        required: true,
        description: "在拍工程/置产编号（如 Q01）",
      },
    ],
    requiredPosts: ["CIO"],
    cosign: false,
    resolveHost: (world) => findRosterHolder(world, { fen: "CIO" }),
    buildArgv: (params) => [
      "zh",
      "post",
      String(params.pipeId),
    ],
  },
  {
    key: "co_invest",
    label: ZONGHUI_OP_LABELS.co_invest,
    params: [
      {
        name: "coId",
        label: "商号编号",
        type: "string",
        required: true,
        description: "商号编号（如 C01）",
      },
      {
        name: "pct",
        label: "投资股数",
        type: "number",
        required: true,
        description: "投资股数（%，1–49）",
      },
    ],
    requiredPosts: ["CIO"],
    cosign: true,
    resolveHost: (world) => findRosterHolder(world, { fen: "CIO" }),
    buildArgv: (params) => [
      "zh",
      "co",
      "invest",
      String(params.coId),
      String(params.pct),
    ],
    isEnabled: (world: Record<string, any>) =>
      world && world.cos ? true : { enabled: false, reason: "请先开启商号名册" },
  },
  {
    key: "co_divest",
    label: ZONGHUI_OP_LABELS.co_divest,
    params: [
      {
        name: "coId",
        label: "商号编号",
        type: "string",
        required: true,
        description: "商号编号（如 C01）",
      },
      {
        name: "pct",
        label: "撤资股数",
        type: "number",
        required: true,
        description: "撤资股数（%，0.1–100）",
      },
    ],
    requiredPosts: ["CIO"],
    cosign: false,
    resolveHost: (world) => findRosterHolder(world, { fen: "CIO" }),
    buildArgv: (params) => [
      "zh",
      "co",
      "divest",
      String(params.coId),
      String(params.pct),
    ],
    isEnabled: (world: Record<string, any>) =>
      world && world.cos ? true : { enabled: false, reason: "请先开启商号名册" },
  },
];

/**
 * 人物对话等只读展示使用的总会账本摘要。
 */
export function summarizeZonghui(world: Record<string, any>): string {
  if (!world || typeof world !== "object" || !world.zh) {
    return "总会功能未开启。";
  }
  const z = world.zh;
  const cash = Number(z.cash ?? 0).toFixed(1);
  const reserve = Number(z.reserve ?? 0).toFixed(1);
  const assetsCount = Array.isArray(z.assets) ? z.assets.length : 0;
  const pipeCount = Array.isArray(z.pipe) ? z.pipe.length : 0;
  const leaseCount = Array.isArray(z.leases) ? z.leases.length : 0;

  let cosSummary = "";
  if (world.cos && Array.isArray(world.cos.list)) {
    const alive = world.cos.list.filter((c: any) => c && c.status === "在营").length;
    const dead = world.cos.list.filter((c: any) => c && c.status === "倒闭").length;
    const stakesCount = Array.isArray(z.stakes) ? z.stakes.length : 0;
    cosSummary = ` 商号：在营 ${alive} 家、倒闭 ${dead} 家，总会参股 ${stakesCount} 家。`;
  }

  return `总会账本摘要：银库 ${cash} 万两，储备金 ${reserve} 万两，持有资产 ${assetsCount} 处，在办工程 ${pipeCount} 项，生效租约 ${leaseCount} 份。${cosSummary}`;
}

export const zonghuiModule: OrgModule = {
  id: "zonghui",
  name: ZONGHUI_ORG_NAME,
  engineVerb: "zh",
  isEnabled: (world: Record<string, any>) => Boolean(world && world.zh),
  ops: zonghuiOps,
  summarize: summarizeZonghui,
  promptHint: ZONGHUI_PROMPT_HINT,
  parseArgvStrict: parseZhArgvStrict,
};
