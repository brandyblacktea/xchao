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
 * 下旨命令白名单与受保护旗标拦截（T04 切片一 · 修 D-04）。
 *
 * 在入锁前校验 argv：
 * 1. 拒绝非下旨子命令（如 init, undo, tick, event, status, month 等）；
 * 2. 拒绝客户端自传 --world, --seed, --force, --json 等受保护旗标；
 * 3. act 的 --type 仅限引擎实际存在的七类（拨款、任免、赈灾、出兵、查案、赏赐、募乡兵）；
 * 4. 严禁未在白名单中的参数旗标。
 *
 * 抛出 PlayerFacingError，在路由外层统一映射为 HTTP 400 (code: 2)。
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
