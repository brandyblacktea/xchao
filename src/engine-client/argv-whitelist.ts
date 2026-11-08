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
