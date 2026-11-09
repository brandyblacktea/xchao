import { PlayerFacingError } from "@/lib/api-error";

/**
 * 允许的下旨子命令白名单。
 * 严禁暴露 init/undo/tick/event/status/month/abm/balance/zh/qi 等内部或专用入口。
 */
export const ALLOWED_EDICT_COMMANDS = new Set(["act", "open", "roster", "policy"]);

/**
 * 引擎中实际存在的七类旨意（以 sim.py ACT_ARGS / TYPES 为准勘误）。
 */
export const ALLOWED_ACT_TYPES = new Set([
  "拨款",
  "任免",
  "赈灾",
  "出兵",
  "查案",
  "赏赐",
  "募乡兵",
]);

/**
 * act 子命令允许的旗标白名单（严格对应 sim.py:549-570 ACT_ARGS）。
 */
export const ALLOWED_ACT_FLAGS = new Set([
  "--type",
  "--target",
  "--amount",
  "--actor",
  "--note",
  "--src",
  "--need",
  "--level",
  "--mode",
  "--post",
  "--faction",
  "--grain",
  "--troops",
  "--on-done",
  "--from",
  "--text",
]);

/**
 * open 子命令允许的旗标白名单。
 */
export const ALLOWED_OPEN_FLAGS = new Set([
  "--plan",
  "--note",
  "--text",
]);

/**
 * roster 子命令允许的旗标白名单（zonghui.py 的 roster 仅接受 --by）。
 */
export const ALLOWED_ROSTER_FLAGS = new Set([
  "--by",
]);

/**
 * policy 子命令允许的旗标白名单。
 */
export const ALLOWED_POLICY_FLAGS = new Set([
  "--set",
  "--clear",
  "--turns",
  "--note",
]);

/**
 * 严禁客户端自传的受保护旗标（由服务端独占注入或严格受限）。
 */
export const PROTECTED_FLAGS = new Set([
  "--world",
  "--seed",
  "--force",
  "--json",
]);

/**
 * act 的单值旗标集合：`--text` 是 store_true 开关，不算单值旗标。
 * 严格解析时只有这些旗标允许出现一次并取值。
 */
const SINGLE_VALUE_ACT_FLAGS: ReadonlySet<string> = new Set(
  [...ALLOWED_ACT_FLAGS].filter((flag) => flag !== "--text"),
);

/**
 * act 严格解析结果（R11）。
 *
 * - `argv`：归一化后的 canonical argv（`--flag=value` 拆成 `--flag value` 两个 token，
 *   保留原出现顺序），可直接交给引擎 `submitEdict`；
 * - `values`：单值旗标 → 值（`--text` 不在此表）；
 * - `text`：是否出现 `--text`（store_true）。
 */
export interface ParsedActArgv {
  argv: string[];
  values: Map<string, string>;
  text: boolean;
}

/**
 * 严格的 act argv 解析（T07 第二切片第四轮 R11）。
 *
 * 背景：冻结引擎用 Python argparse 解析 act，**重复旗标取最后一个**；而网页端原先
 * 按「第一个值」解释（`flagValue` first-wins）。两边口径不同时，预览/确认内容会与
 * 实际执行不一致（如 `--amount 0.1 --amount 0.05` 预览 0.1、真实引擎按 0.05 扣），
 * 并可绕过 R7 精度与 R8 主办人门禁。因此 act argv 在构建/批准/执行前必须走这里：
 *
 * 1. 先 `validateEdictArgv(argv)`：受保护旗标、子命令/act 旗标白名单、`--type`
 *    合法类型等**既有错误消息逐字保留**；
 * 2. act 只允许「长选项 + 值」序列，支持 `--flag value` 与 `--flag=value` 两种写法；
 * 3. **任何旗标重复一律拒绝**（含两种写法混用、同值重复、`--text` 重复），绝不
 *    last-wins 或 first-wins；
 * 4. 缺值（结尾、后接 `--flag`/`-x`/`--`）、`--flag=` 空值、`--text=xxx` → 拒绝；
 * 5. 裸位置参数、`--`、单个 `-`、短选项、argparse 缩写（如 `--tar`）→ 拒绝；
 * 6. 返回 canonical argv（`=value` 拆成两个 token）与 `values` Map。
 *
 * 抛出 PlayerFacingError，在路由外层统一映射为 HTTP 400 (code: 2)。
 */
export function parseActArgvStrict(argv: string[]): ParsedActArgv {
  // 1) 复用既有的下旨校验：受保护旗标 / 子命令白名单 / act 旗标白名单 / --type。
  //    这些既有报错文案（如「--world 由服务端指定」「--type 不在合法类型列表中」）
  //    在这一步原样抛出，R11 只在其后追加「结构严格性」错误。
  validateEdictArgv(argv);

  const cmd = argv[0];
  if (cmd !== "act") {
    throw new PlayerFacingError(`严格解析仅支持 act 子命令（收到 "${cmd ?? ""}"）`);
  }

  const canonical: string[] = ["act"];
  const values = new Map<string, string>();
  let text = false;

  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (token === undefined) continue;

    if (token === "--") {
      throw new PlayerFacingError(
        'act 命令不接受 "--" 分隔符：act 只允许 "--旗标 值" 序列',
      );
    }

    if (!token.startsWith("--")) {
      if (token === "" || token.trim().length === 0) {
        throw new PlayerFacingError("act 命令不接受空参数：act 只允许 \"--旗标 值\" 序列");
      }
      if (token.startsWith("-")) {
        throw new PlayerFacingError(
          `短选项 "${token}" 不允许：act 只接受长选项（--type/--target/…）`,
        );
      }
      throw new PlayerFacingError(
        `act 命令不接受位置参数 "${token}"：act 只允许 "--旗标 值" 序列`,
      );
    }

    const eq = token.indexOf("=");
    const flag = eq < 0 ? token : token.slice(0, eq);

    // --text 是 store_true：只允许裸 --text 出现一次，不接受 `--text=...`。
    if (flag === "--text") {
      if (eq >= 0) {
        throw new PlayerFacingError(
          "--text 是开关（store_true），不接受值；请单独写 --text",
        );
      }
      if (text) {
        throw new PlayerFacingError(
          '旗标 "--text" 重复出现：act 严格拒绝重复旗标，避免预览/确认与实际执行不一致',
        );
      }
      text = true;
      canonical.push("--text");
      continue;
    }

    if (!SINGLE_VALUE_ACT_FLAGS.has(flag)) {
      // validateEdictArgv 已按白名单挡住未知旗标（含 argparse 缩写）；这里兜底。
      throw new PlayerFacingError(`旗标 "${flag}" 不在 act 允许的参数白名单中`);
    }
    if (values.has(flag)) {
      throw new PlayerFacingError(
        `旗标 "${flag}" 重复出现：act 严格拒绝重复旗标，避免预览/确认与实际执行不一致`,
      );
    }

    let rawValue: string;
    if (eq >= 0) {
      rawValue = token.slice(eq + 1);
    } else {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new PlayerFacingError(`旗标 "${flag}" 缺少值：act 只允许 "--旗标 值" 序列`);
      }
      if (next.startsWith("-")) {
        throw new PlayerFacingError(
          `旗标 "${flag}" 缺少值：下一个 token "${next}" 以 "-" 开头，会被引擎当作选项`,
        );
      }
      rawValue = next;
      i++;
    }

    const value = rawValue.trim();
    if (value.length === 0) {
      throw new PlayerFacingError(`旗标 "${flag}" 的值为空：act 不接受空值`);
    }
    if (value.startsWith("-")) {
      // canonical 形式是 `--flag value` 两个 token；以 "-" 开头的值会被 argparse
      // 当成新选项，执行时必然与预览不同，故一律拒绝（含 --flag=-x 写法）。
      throw new PlayerFacingError(
        `旗标 "${flag}" 的值 "${value}" 不得以 "-" 开头（会被引擎当作选项）`,
      );
    }

    values.set(flag, value);
    canonical.push(flag, value);
  }

  return { argv: canonical, values, text };
}

/**
 * open 的单值旗标集合：`--text` 是 store_true 开关，不算单值旗标。
 */
const SINGLE_VALUE_OPEN_FLAGS: ReadonlySet<string> = new Set([
  "--plan",
  "--note",
]);

/**
 * open 严格解析结果。
 *
 * - `argv`：归一化后的 canonical argv，以 `["open", "--plan", plan, ...]` 组织；
 * - `values`：单值旗标 → 值；
 * - `text`：是否出现 `--text`。
 */
export interface ParsedOpenArgv {
  argv: string[];
  values: Map<string, string>;
  text: boolean;
}

/**
 * 严格的 open argv 解析（T07-P2 A⑬ 开放旨意）。
 * 与 parseActArgvStrict 同级，严格校验结构，拒绝重复旗标、空值、未知旗标与位置参数。
 */
export function parseOpenArgvStrict(argv: string[]): ParsedOpenArgv {
  validateEdictArgv(argv);

  const cmd = argv[0];
  if (cmd !== "open") {
    throw new PlayerFacingError(`严格解析仅支持 open 子命令（收到 "${cmd ?? ""}"）`);
  }

  const values = new Map<string, string>();
  let text = false;

  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (token === undefined) continue;

    if (token === "--") {
      throw new PlayerFacingError(
        'open 命令不接受 "--" 分隔符：open 只允许 "--旗标 值" 序列',
      );
    }

    if (!token.startsWith("--")) {
      if (token === "" || token.trim().length === 0) {
        throw new PlayerFacingError("open 命令不接受空参数：open 只允许 \"--旗标 值\" 序列");
      }
      if (token.startsWith("-")) {
        throw new PlayerFacingError(
          `短选项 "${token}" 不允许：open 只接受长选项（--plan/--note）`,
        );
      }
      throw new PlayerFacingError(
        `open 命令不接受位置参数 "${token}"：open 只允许 "--旗标 值" 序列`,
      );
    }

    const eq = token.indexOf("=");
    const flag = eq < 0 ? token : token.slice(0, eq);

    if (flag === "--text") {
      if (eq >= 0) {
        throw new PlayerFacingError(
          "--text 是开关（store_true），不接受值；请单独写 --text",
        );
      }
      if (text) {
        throw new PlayerFacingError(
          '旗标 "--text" 重复出现：open 严格拒绝重复旗标，避免预览/确认与实际执行不一致',
        );
      }
      text = true;
      continue;
    }

    if (!SINGLE_VALUE_OPEN_FLAGS.has(flag)) {
      throw new PlayerFacingError(`旗标 "${flag}" 不在 open 允许的参数白名单中`);
    }
    if (values.has(flag)) {
      throw new PlayerFacingError(
        `旗标 "${flag}" 重复出现：open 严格拒绝重复旗标，避免预览/确认与实际执行不一致`,
      );
    }

    let rawValue: string;
    if (eq >= 0) {
      rawValue = token.slice(eq + 1);
    } else {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new PlayerFacingError(`旗标 "${flag}" 缺少值：open 只允许 "--旗标 值" 序列`);
      }
      if (next.startsWith("-")) {
        throw new PlayerFacingError(
          `旗标 "${flag}" 缺少值：下一个 token "${next}" 以 "-" 开头，会被引擎当作选项`,
        );
      }
      rawValue = next;
      i++;
    }

    const value = rawValue.trim();
    if (value.length === 0) {
      throw new PlayerFacingError(`旗标 "${flag}" 的值为空：open 不接受空值`);
    }
    if (value.startsWith("-")) {
      throw new PlayerFacingError(
        `旗标 "${flag}" 的值 "${value}" 不得以 "-" 开头（会被引擎当作选项）`,
      );
    }

    values.set(flag, value);
  }

  const planValue = values.get("--plan");
  if (!planValue) {
    throw new PlayerFacingError("open 子命令缺少必需的 --plan 参数");
  }

  const canonical: string[] = ["open", "--plan", planValue];
  const noteValue = values.get("--note");
  if (noteValue !== undefined) {
    canonical.push("--note", noteValue);
  }
  if (text) {
    canonical.push("--text");
  }

  return { argv: canonical, values, text };
}

/**
 * 下旨命令白名单与受保护旗标拦截（T04 切片一 · 修 D-04）。
 *
 * 在入锁前校验 argv：
 * 1. 拒绝非下旨子命令（如 init, undo, tick, event, status, month 等）；
 * 2. 拒绝客户端自传 --world, --seed, --force, --json 等受保护旗标；
 * 3. act 的 --type 仅限引擎实际存在的七类（拨款、任免、赈灾、出兵、查案、赏赐、募乡兵）；
 * 4. 严禁未在白名单中的参数旗标。
 *
 * 抛出 PlayerFacingError，在路由外层统一映射为 HTTP 400 (code: 2)。
 * （R11：act 的结构严格性——重复旗标、缺值、位置参数等——见 `parseActArgvStrict`。）
 */
export function validateEdictArgv(argv: string[]): void {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new PlayerFacingError("缺少可执行的命令");
  }

  const cmd = argv[0];
  if (!cmd || !ALLOWED_EDICT_COMMANDS.has(cmd)) {
    throw new PlayerFacingError(
      `子命令 "${cmd ?? ""}" 不在允许的下旨白名单中（仅允许 act, open, roster, policy）`,
    );
  }

  // 检查受保护旗标
  for (const token of argv) {
    if (!token) continue;
    if (token === "--world" || token.startsWith("--world=")) {
      throw new PlayerFacingError("--world 由服务端指定，调用方不要传");
    }
    if (token === "--seed" || token.startsWith("--seed=")) {
      throw new PlayerFacingError("严禁客户端指定 --seed 随机数种子");
    }
    if (token === "--force" || token.startsWith("--force=")) {
      throw new PlayerFacingError("下旨接口严禁传入 --force 旗标");
    }
    if (token === "--json" || token.startsWith("--json=")) {
      throw new PlayerFacingError("--json 由服务端指定，调用方不要传");
    }
  }

  if (cmd === "act") {
    let typeValue: string | undefined;

    for (let i = 1; i < argv.length; i++) {
      const token = argv[i];
      if (!token) continue;
      if (token.startsWith("--")) {
        const flagName = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
        if (!ALLOWED_ACT_FLAGS.has(flagName)) {
          throw new PlayerFacingError(`旗标 "${flagName}" 不在 act 允许的参数白名单中`);
        }
        if (flagName === "--type") {
          typeValue = token.includes("=") ? token.slice(token.indexOf("=") + 1) : argv[i + 1];
        }
      }
    }

    if (!typeValue) {
      throw new PlayerFacingError("act 子命令缺少必需的 --type 参数");
    }
    if (!ALLOWED_ACT_TYPES.has(typeValue)) {
      throw new PlayerFacingError(
        `act 的 --type "${typeValue}" 不在合法类型列表中（仅允许：拨款、任免、赈灾、出兵、查案、赏赐、募乡兵）`,
      );
    }
  } else if (cmd === "open") {
    for (let i = 1; i < argv.length; i++) {
      const token = argv[i];
      if (!token) continue;
      if (token.startsWith("--")) {
        const flagName = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
        if (!ALLOWED_OPEN_FLAGS.has(flagName)) {
          throw new PlayerFacingError(`旗标 "${flagName}" 不在 open 允许的参数白名单中`);
        }
      }
    }
  } else if (cmd === "roster") {
    if (argv[1] !== "replace") {
      throw new PlayerFacingError(`roster 子命令仅允许 replace 操作`);
    }
    const oldName = argv[2];
    const newName = argv[3];
    if (!oldName || oldName.startsWith("-") || !newName || newName.startsWith("-")) {
      throw new PlayerFacingError("roster replace 必须提供旧人与新人姓名，且姓名不得以 '-' 开头");
    }
    for (let i = 4; i < argv.length; i++) {
      const token = argv[i];
      if (!token) continue;
      if (token.startsWith("-")) {
        const flagName = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
        if (!ALLOWED_ROSTER_FLAGS.has(flagName)) {
          throw new PlayerFacingError(`旗标 "${flagName}" 不在 roster 允许的参数白名单中`);
        }
        if (token === flagName && !token.includes("=")) {
          i++;
        }
      }
    }
  } else if (cmd === "policy") {
    for (let i = 1; i < argv.length; i++) {
      const token = argv[i];
      if (!token) continue;
      if (token.startsWith("--")) {
        const flagName = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
        if (!ALLOWED_POLICY_FLAGS.has(flagName)) {
          throw new PlayerFacingError(`旗标 "${flagName}" 不在 policy 允许的参数白名单中`);
        }
      }
    }
  }
}

export const AUTO_FIXED_BY = "圣裁（网页设置）";

export interface ParsedAutoArgv {
  canonicalArgv: string[];
  op: "show" | "on" | "off" | "preset" | "set";
  key?: "xun_per_tick" | "every_days";
  value?: number;
  preset?: "daily";
}

/**
 * auto 子命令严格解析与封闭白名单拦截（T05-b3 委员会裁决）。
 *
 * 封闭白名单只允许以下命令：
 * - auto on
 * - auto off
 * - auto show
 * - auto preset daily
 * - auto set xun_per_tick 1 | 3
 * - auto set every_days 1 | 2
 *
 * 其余一律拒绝：preset tri、route、set 其他键或其他值、重复旗标、未知旗标、位置参数。
 * --by 由服务端固定为「圣裁（网页设置）」，严禁客户端自传。
 */
export function parseAutoArgvStrict(argv: string[]): ParsedAutoArgv {
  if (!Array.isArray(argv) || argv.length < 2) {
    throw new PlayerFacingError("缺少可执行的 auto 子命令");
  }

  const [cmd, op, ...rest] = argv;
  if (cmd !== "auto") {
    throw new PlayerFacingError(`只接受 auto 开头的子命令（收到: "${cmd}"）`);
  }

  // 严禁客户端自传 --by 或任何旗标
  for (const token of argv) {
    if (!token) continue;
    if (token === "--by" || token.startsWith("--by=")) {
      throw new PlayerFacingError("--by 由服务端指定，不接受客户端传入");
    }
    if (token.startsWith("-")) {
      throw new PlayerFacingError(`未知或非法旗标: "${token}"`);
    }
  }

  if (op === "show") {
    if (rest.length > 0) {
      throw new PlayerFacingError("auto show 不接受额外参数");
    }
    return { canonicalArgv: ["auto", "show"], op: "show" };
  }

  if (op === "on") {
    if (rest.length > 0) {
      throw new PlayerFacingError("auto on 不接受额外参数");
    }
    return { canonicalArgv: ["auto", "on", "--by", AUTO_FIXED_BY], op: "on" };
  }

  if (op === "off") {
    if (rest.length > 0) {
      throw new PlayerFacingError("auto off 不接受额外参数");
    }
    return { canonicalArgv: ["auto", "off", "--by", AUTO_FIXED_BY], op: "off" };
  }

  if (op === "preset") {
    if (rest.length !== 1) {
      throw new PlayerFacingError("auto preset 必须且仅接受一个预设名参数");
    }
    const presetName = rest[0];
    if (presetName === "daily") {
      return {
        canonicalArgv: ["auto", "preset", "daily", "--by", AUTO_FIXED_BY],
        op: "preset",
        preset: "daily",
      };
    }
    if (presetName === "tri") {
      throw new PlayerFacingError("网页暂不支持 tri 预设，仅允许 daily 预设");
    }
    throw new PlayerFacingError(`不允许的预设名 "${presetName}"（仅允许 daily）`);
  }

  if (op === "set") {
    if (rest.length !== 2) {
      throw new PlayerFacingError("auto set 必须且仅接受一个键与一个值参数");
    }
    const [key, valStr] = rest;
    if (key === "xun_per_tick") {
      if (valStr !== "1" && valStr !== "3") {
        throw new PlayerFacingError(`xun_per_tick 的值只能是 1 或 3（收到: "${valStr}"）`);
      }
      return {
        canonicalArgv: ["auto", "set", "xun_per_tick", valStr, "--by", AUTO_FIXED_BY],
        op: "set",
        key: "xun_per_tick",
        value: Number(valStr),
      };
    }
    if (key === "every_days") {
      if (valStr !== "1" && valStr !== "2") {
        throw new PlayerFacingError(`every_days 的值只能是 1 或 2（收到: "${valStr}"）`);
      }
      return {
        canonicalArgv: ["auto", "set", "every_days", valStr, "--by", AUTO_FIXED_BY],
        op: "set",
        key: "every_days",
        value: Number(valStr),
      };
    }
    throw new PlayerFacingError(`auto set 不允许设置键 "${key}"（仅允许 xun_per_tick, every_days）`);
  }

  if (op === "route") {
    throw new PlayerFacingError("auto route 命令不在白名单中，一律拒绝");
  }

  throw new PlayerFacingError(`不允许的 auto 操作 "${op}"（仅允许 show, on, off, preset, set）`);
}

// ── 总会（zh）命令封闭白名单解析（SPEC §4.14 与裁决 2026-11-08） ──

export const ZH_FIXED_BY = "圣裁（网页口谕）";

/** 总会允许的省名（与 sim.PROVS 逐字一致）。 */
export const ZH_VALID_PROVS = ["北直隶", "浙江", "宣大", "其余诸省"] as const;
export type ZhValidProv = (typeof ZH_VALID_PROVS)[number];

/** 总会置产允许的类型（与 zonghui.py 逐字一致）。 */
export const ZH_VALID_KINDS = ["货栈", "铺面", "码头地", "仓房"] as const;
export type ZhValidKind = (typeof ZH_VALID_KINDS)[number];

export interface ParsedZhArgv {
  canonicalArgv: string[];
  op: "inject" | "bid" | "sell" | "lease" | "post" | "co_invest" | "co_divest";
  [key: string]: any;
}

function parseZhNumber(raw: unknown, what: string, lo: number, hi: number): { str: string; num: number } {
  if (raw === undefined || raw === null || raw === "") {
    throw new PlayerFacingError(`${what}不能为空`);
  }
  const clean = String(raw).replace(/万两/g, "").replace(/万/g, "").trim();
  const num = Number(clean);
  if (isNaN(num) || !isFinite(num)) {
    throw new PlayerFacingError(`${what}须为有效数字（收到: "${raw}"）`);
  }
  if (num < lo || num > hi) {
    throw new PlayerFacingError(`${what}须在 ${lo}–${hi} 之间（收到: "${raw}"）`);
  }
  return { str: clean, num };
}

function validateZhWho(who: string): string {
  const trimmed = who.trim();
  if (trimmed.length === 0) {
    throw new PlayerFacingError("who 参数不能为空");
  }
  if (trimmed.length > 16) {
    throw new PlayerFacingError(`who 参数长度不得超过 16 字（收到 ${trimmed.length} 字）`);
  }
  if (/[\x00-\x1F\x7F]/.test(trimmed)) {
    throw new PlayerFacingError("who 参数不得包含控制字符或换行");
  }
  return trimmed;
}

function validateZhName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    throw new PlayerFacingError("竞拍置产名称不能为空");
  }
  if (trimmed.startsWith("-")) {
    throw new PlayerFacingError(`竞拍置产名称不得以 "-" 开头`);
  }
  if (trimmed.length > 12) {
    throw new PlayerFacingError(`竞拍置产名称不得超过 12 字（收到 ${trimmed.length} 字）`);
  }
  if (/[\x00-\x1F\x7F]/.test(trimmed)) {
    throw new PlayerFacingError("竞拍置产名称不得包含控制字符或换行");
  }
  return trimmed;
}

function validateZhId(id: string, what: string): string {
  const trimmed = id.trim();
  if (trimmed.length === 0) {
    throw new PlayerFacingError(`${what}不能为空`);
  }
  if (trimmed.startsWith("-")) {
    throw new PlayerFacingError(`${what}不得以 "-" 开头`);
  }
  return trimmed;
}

/**
 * 严格解析与规范化总会命令 argv（纯函数）。
 *
 * 封闭白名单规则：
 * 1. 仅允许 inject, bid, sell, lease, post 五个子命令；
 * 2. 拒绝 on, off, rule, load（涉文件路径）, show 等所有其他子命令；
 * 3. 任何客户端/模型传入的 --by 一律拒绝，服务端固定为「圣裁（网页口谕）」；
 * 4. 严禁重复旗标、未知旗标、多余位置参数；
 * 5. 数额范围严格对照 zonghui.py cmd_zh；
 * 6. 省名只能取 sim.PROVS；--kind 只能是 货栈/铺面/码头地/仓房；
 * 7. --who 限 16 字且过滤控制字符与换行；名称限 12 字。
 */
export function parseZhArgvStrict(argv: string[]): ParsedZhArgv {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new PlayerFacingError("缺少可执行的 zh 命令");
  }

  // 允许重验已由服务端规范化追加过 "--by 圣裁（网页口谕）" 的 canonical argv。
  // 若末尾正是服务端的固定出处，则暂剥离后校验；若仍含有其他 --by 则一律拒绝。
  let tokens = argv;
  if (
    argv.length >= 2 &&
    argv[argv.length - 2] === "--by" &&
    argv[argv.length - 1] === ZH_FIXED_BY
  ) {
    tokens = argv.slice(0, -2);
  }

  const [cmd, op, ...rest] = tokens;
  if (cmd !== "zh") {
    throw new PlayerFacingError(`只接受 zh 开头的子命令（收到: "${cmd}"）`);
  }

  // 严禁客户端自传 --by 或任何 --by= 变体
  for (const token of tokens) {
    if (!token) continue;
    if (token === "--by" || token.startsWith("--by=")) {
      throw new PlayerFacingError("--by 由服务端指定，不接受客户端传入");
    }
  }

  if (!op) {
    throw new PlayerFacingError("缺少 zh 子命令");
  }

  // 明确拒绝非开放子命令
  if (op === "load") {
    throw new PlayerFacingError("zh load 命令涉及文件读取，严禁开放");
  }
  if (op === "rule") {
    throw new PlayerFacingError("zh rule 命令未开放");
  }
  if (op === "on" || op === "off") {
    throw new PlayerFacingError(`zh ${op} 命令未开放`);
  }
  if (op === "show") {
    throw new PlayerFacingError("zh show 命令未开放");
  }
  if (!["inject", "bid", "sell", "lease", "post", "co"].includes(op)) {
    throw new PlayerFacingError(`不允许的 zh 操作 "${op}"（仅允许 inject, bid, sell, lease, post, co）`);
  }

  // 解析位置参数与旗标
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
  const seenFlags = new Set<string>();

  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token) continue;

    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const flagName = eq >= 0 ? token.slice(0, eq) : token;

      if (seenFlags.has(flagName)) {
        throw new PlayerFacingError(`旗标 "${flagName}" 重复出现：zh 严格拒绝重复旗标`);
      }
      seenFlags.add(flagName);

      if (flagName === "--open") {
        if (eq >= 0) {
          throw new PlayerFacingError(`旗标 "--open" 为布尔旗标，不接受值`);
        }
        flags.set("--open", true);
        continue;
      }

      let val: string;
      if (eq >= 0) {
        val = token.slice(eq + 1);
      } else {
        const next = rest[i + 1];
        if (next === undefined) {
          throw new PlayerFacingError(`旗标 "${flagName}" 缺少值`);
        }
        if (next.startsWith("-")) {
          throw new PlayerFacingError(`旗标 "${flagName}" 缺少值：下一个参数 "${next}" 是旗标`);
        }
        val = next;
        i++;
      }

      const trimmedVal = val.trim();
      if (!trimmedVal) {
        throw new PlayerFacingError(`旗标 "${flagName}" 的值不能为空`);
      }
      if (trimmedVal.startsWith("-")) {
        throw new PlayerFacingError(`旗标 "${flagName}" 的值 "${trimmedVal}" 不得以 "-" 开头`);
      }
      flags.set(flagName, trimmedVal);
    } else if (token.startsWith("-")) {
      throw new PlayerFacingError(`未知或非法旗标: "${token}"`);
    } else {
      positionals.push(token);
    }
  }

  // 1. inject <数额>
  if (op === "inject") {
    if (flags.size > 0) {
      const unknownFlag = Array.from(flags.keys())[0];
      throw new PlayerFacingError(`zh inject 不支持旗标 "${unknownFlag}"`);
    }
    if (positionals.length !== 1) {
      throw new PlayerFacingError(`zh inject 必须且仅接受一个数额参数（收到 ${positionals.length} 个）`);
    }
    const amt = parseZhNumber(positionals[0]!, "注资数额", 0.1, 1e5);
    return {
      canonicalArgv: ["zh", "inject", amt.str, "--by", ZH_FIXED_BY],
      op: "inject",
      amount: amt.num,
    };
  }

  // 2. bid <名称> --need <数额> [--prov <省>] [--kind <类>] [--open]
  if (op === "bid") {
    const allowed = new Set(["--need", "--prov", "--kind", "--open"]);
    for (const flag of flags.keys()) {
      if (!allowed.has(flag)) {
        throw new PlayerFacingError(`zh bid 不支持旗标 "${flag}"`);
      }
    }
    if (positionals.length !== 1) {
      throw new PlayerFacingError(`zh bid 必须且仅接受一个名称参数（收到 ${positionals.length} 个）`);
    }
    const name = validateZhName(positionals[0]!);
    const rawNeed = flags.get("--need");
    if (typeof rawNeed !== "string" || !rawNeed.trim()) {
      throw new PlayerFacingError("zh bid 缺少必需的 --need 参数");
    }
    const need = parseZhNumber(rawNeed, "竞拍数额", 0.5, 1e4);

    let prov: string | undefined;
    if (flags.has("--prov")) {
      const p = flags.get("--prov") as string;
      if (!(ZH_VALID_PROVS as readonly string[]).includes(p)) {
        throw new PlayerFacingError(`省名只有：${ZH_VALID_PROVS.join("、")}（收到: "${p}"）`);
      }
      prov = p;
    }

    let kind: string | undefined;
    if (flags.has("--kind")) {
      const k = flags.get("--kind") as string;
      if (!(ZH_VALID_KINDS as readonly string[]).includes(k)) {
        throw new PlayerFacingError(`类型只有：${ZH_VALID_KINDS.join("、")}（收到: "${k}"）`);
      }
      kind = k;
    }

    const isOpen = flags.get("--open") === true;

    const canonical: string[] = ["zh", "bid", name, "--need", need.str];
    if (prov) canonical.push("--prov", prov);
    if (kind) canonical.push("--kind", kind);
    if (isOpen) canonical.push("--open");
    canonical.push("--by", ZH_FIXED_BY);

    return {
      canonicalArgv: canonical,
      op: "bid",
      name,
      need: need.num,
      prov,
      kind,
      open: isOpen,
    };
  }

  // 3. sell <股数> --need <价银> [--who <认购人>]
  if (op === "sell") {
    const allowed = new Set(["--need", "--who"]);
    for (const flag of flags.keys()) {
      if (!allowed.has(flag)) {
        throw new PlayerFacingError(`zh sell 不支持旗标 "${flag}"`);
      }
    }
    if (positionals.length !== 1) {
      throw new PlayerFacingError(`zh sell 必须且仅接受一个股数参数（收到 ${positionals.length} 个）`);
    }
    const pct = parseZhNumber(positionals[0]!, "股数（%）", 1, 49);
    const rawNeed = flags.get("--need");
    if (typeof rawNeed !== "string" || !rawNeed.trim()) {
      throw new PlayerFacingError("zh sell 缺少必需的 --need 参数");
    }
    const need = parseZhNumber(rawNeed, "卖股价银", 0.1, 1e5);

    let who: string | undefined;
    if (flags.has("--who")) {
      who = validateZhWho(flags.get("--who") as string);
    }

    const canonical: string[] = ["zh", "sell", pct.str, "--need", need.str];
    if (who) canonical.push("--who", who);
    canonical.push("--by", ZH_FIXED_BY);

    return {
      canonicalArgv: canonical,
      op: "sell",
      pct: pct.num,
      need: need.num,
      who,
    };
  }

  // 4. lease <资产编号> [--base <数额>] [--share <比例>] [--who <对象>] [--turns <旬数>]
  if (op === "lease") {
    const allowed = new Set(["--base", "--share", "--who", "--turns"]);
    for (const flag of flags.keys()) {
      if (!allowed.has(flag)) {
        throw new PlayerFacingError(`zh lease 不支持旗标 "${flag}"`);
      }
    }
    if (positionals.length !== 1) {
      throw new PlayerFacingError(`zh lease 必须且仅接受一个资产编号参数（收到 ${positionals.length} 个）`);
    }
    const assetId = validateZhId(positionals[0]!, "资产编号");

    let base: { str: string; num: number } | undefined;
    if (flags.has("--base")) {
      base = parseZhNumber(flags.get("--base"), "底租（年）", 0, 1e5);
    }

    let share: { str: string; num: number } | undefined;
    if (flags.has("--share")) {
      share = parseZhNumber(flags.get("--share"), "分成", 0, 1.0);
    }

    let who: string | undefined;
    if (flags.has("--who")) {
      who = validateZhWho(flags.get("--who") as string);
    }

    let turns: number | undefined;
    if (flags.has("--turns")) {
      const rawTurns = flags.get("--turns");
      if (typeof rawTurns !== "string" || !rawTurns.trim()) {
        throw new PlayerFacingError("zh lease 缺少 --turns 参数值");
      }
      const t = parseInt(rawTurns, 10);
      if (isNaN(t) || t <= 0 || String(t) !== rawTurns.trim()) {
        throw new PlayerFacingError(`租期（旬数）须为正整数（收到: "${rawTurns}"）`);
      }
      if (t > 360) {
        throw new PlayerFacingError(`租期（旬数）不能超过 360 旬（收到: "${rawTurns}"）`);
      }
      turns = t;
    }

    const canonical: string[] = ["zh", "lease", assetId];
    if (base) canonical.push("--base", base.str);
    if (share) canonical.push("--share", share.str);
    if (who) canonical.push("--who", who);
    if (turns !== undefined) canonical.push("--turns", String(turns));
    canonical.push("--by", ZH_FIXED_BY);

    return {
      canonicalArgv: canonical,
      op: "lease",
      assetId,
      base: base?.num,
      share: share?.num,
      who,
      turns,
    };
  }

  // 5. post <在拍编号>
  if (op === "post") {
    if (flags.size > 0) {
      const unknownFlag = Array.from(flags.keys())[0];
      throw new PlayerFacingError(`zh post 不支持旗标 "${unknownFlag}"`);
    }
    if (positionals.length !== 1) {
      throw new PlayerFacingError(`zh post 必须且仅接受一个在拍编号参数（收到 ${positionals.length} 个）`);
    }
    const pipeId = validateZhId(positionals[0]!, "在拍编号");
    return {
      canonicalArgv: ["zh", "post", pipeId, "--by", ZH_FIXED_BY],
      op: "post",
      pipeId,
    };
  }

  // 6. co invest / divest
  if (op === "co") {
    if (flags.size > 0) {
      const unknownFlag = Array.from(flags.keys())[0];
      throw new PlayerFacingError(`zh co 不支持旗标 "${unknownFlag}"`);
    }
    const subop = positionals[0];
    if (!subop) {
      throw new PlayerFacingError("缺少 zh co 操作（仅允许 invest, divest）");
    }
    if (subop === "on") {
      throw new PlayerFacingError("zh co on 只能通过商号开启接口执行，不进口谕白名单");
    }
    if (subop === "show") {
      throw new PlayerFacingError("zh co show 命令未开放");
    }
    if (subop !== "invest" && subop !== "divest") {
      throw new PlayerFacingError(`不允许的 zh co 操作 "${subop}"（仅允许 invest, divest）`);
    }

    if (positionals.length !== 3) {
      throw new PlayerFacingError(
        `zh co ${subop} 必须且仅接受商号编号与股数两个参数（收到 ${positionals.length - 1} 个）`,
      );
    }

    const cid = positionals[1]!.trim();
    if (!/^C\d{2}$/.test(cid)) {
      throw new PlayerFacingError(`商号编号格式必须为 C 加两位数字（如 C01，收到: "${cid}"）`);
    }

    if (subop === "invest") {
      const pct = parseZhNumber(positionals[2], "股数（%）", 1, 49);
      return {
        canonicalArgv: ["zh", "co", "invest", cid, pct.str, "--by", ZH_FIXED_BY],
        op: "co_invest",
        subop: "invest",
        coId: cid,
        pct: pct.num,
      };
    } else {
      const pct = parseZhNumber(positionals[2], "股数（%）", 0.1, 100);
      return {
        canonicalArgv: ["zh", "co", "divest", cid, pct.str, "--by", ZH_FIXED_BY],
        op: "co_divest",
        subop: "divest",
        coId: cid,
        pct: pct.num,
      };
    }
  }

  throw new PlayerFacingError(`未知的 zh 操作 "${op}"`);
}

