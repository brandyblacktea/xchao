/**
 * 推进方式与补算纯函数文案与状态逻辑（T05 C⑯）。
 *
 * 供朝堂首页「推进方式设置」与「补算横幅」组件复用，保持界面文案与判断逻辑集中且可单测。
 */

export type AdvanceMode = "off" | "lazy" | "background";
export type AdvancePreset = "每天 1 旬" | "每天 3 旬" | "隔天 1 旬" | "daily";

export interface AdvanceModeView {
  mode: AdvanceMode;
  autoOn: boolean;
  cadence: "day" | "slots";
  xunPerTick: number;
  everyDays: number;
  lastSlotDate: string | null;
  canCatchUp: boolean;
  version: number;
}

export interface CatchUpPlanData {
  pendingSlots: number;
  pendingXun: number;
  capped: boolean;
  abandonedSlots: number;
  fromDate: string | null;
  toDate: string | null;
  skipEdictMayReduce?: boolean;
  undoBlockedAfter?: boolean;
}

export interface CatchUpExecutionData {
  done: boolean;
  advancedSlots: number;
  advancedXun: number;
  remainingSlots: number;
  remainingXun: number;
  currentDate: string | null;
  turn: number;
}

export interface AdvanceModeOption {
  mode: AdvanceMode;
  label: string;
  hint: string;
}

export const ADVANCE_MODE_OPTIONS: AdvanceModeOption[] = [
  {
    mode: "off",
    label: "关闭",
    hint: "默认，只有下旨才推进",
  },
  {
    mode: "lazy",
    label: "打开游戏时补算",
    hint: "不在后台跑，不产生后台计算",
  },
  {
    mode: "background",
    label: "后台自动",
    hint: "由定时任务推进；特别说明：定时任务目前尚未启用，选了也不会在后台推进",
  },
];

export const ADVANCE_PRESET_OPTIONS: {
  preset: "每天 1 旬" | "每天 3 旬" | "隔天 1 旬";
  label: string;
  hint: string;
}[] = [
  { preset: "每天 1 旬", label: "每天 1 旬", hint: "默认" },
  { preset: "每天 3 旬", label: "每天 3 旬", hint: "推进较快" },
  { preset: "隔天 1 旬", label: "隔天 1 旬", hint: "每 2 天推进 1 旬" },
];

export function advanceModeLabel(mode: AdvanceMode): string {
  switch (mode) {
    case "off":
      return "关闭";
    case "lazy":
      return "打开游戏时补算";
    case "background":
      return "后台自动";
    default:
      return mode;
  }
}

/**
 * 格式化当前推进速度展示（每天几旬、隔几天）。
 */
export function formatAdvanceSpeed(view: {
  cadence: string;
  xunPerTick: number;
  everyDays: number;
}): string {
  if (view.cadence === "slots") {
    return "按时段推进";
  }
  if (view.everyDays === 1) {
    return `每天 ${view.xunPerTick} 旬`;
  }
  return `每 ${view.everyDays} 天 ${view.xunPerTick} 旬`;
}

/**
 * 判定是否应展示补算横幅。
 * 只有当 canCatchUp === true 且 pendingSlots > 0 时才展示。
 * pendingSlots === 0 时绝不展示，不挂空横幅。
 */
export function shouldShowCatchUpBanner(
  advanceMode: { canCatchUp?: boolean } | null,
  plan: { pendingSlots?: number } | null,
): boolean {
  if (!advanceMode || !advanceMode.canCatchUp) return false;
  if (!plan || typeof plan.pendingSlots !== "number") return false;
  return plan.pendingSlots > 0;
}

/**
 * 计算距上次已过天数。
 */
export function calculateDaysElapsed(plan: {
  abandonedSlots?: number;
  pendingSlots: number;
}): number {
  return (plan.abandonedSlots ?? 0) + plan.pendingSlots;
}

/**
 * 补算横幅主文案：“距上次已过 N 天，可补算 X 旬（从 fromDate 到 toDate）”。
 */
export function formatCatchUpBannerText(plan: {
  pendingSlots: number;
  pendingXun: number;
  abandonedSlots?: number;
  fromDate: string | null;
  toDate: string | null;
}): string {
  const days = calculateDaysElapsed(plan);
  const range =
    plan.fromDate && plan.toDate
      ? `（从 ${plan.fromDate} 到 ${plan.toDate}）`
      : plan.fromDate
        ? `（从 ${plan.fromDate} 起）`
        : "";
  return `距上次已过 ${days} 天，可补算 ${plan.pendingXun} 旬${range}`;
}

export const CATCH_UP_WARNING_UNDO = "补算之后不能再收回成命";
export const CATCH_UP_WARNING_SKIP = "遇到未决的旨意时，补算可能比预计少推一旬";

/**
 * 截断提示文案（仅 capped === true 时存在）。
 */
export function formatCatchUpCappedNotice(plan: {
  capped: boolean;
  pendingXun: number;
  abandonedSlots?: number;
}): string | null {
  if (!plan.capped) return null;
  const abandoned = plan.abandonedSlots ?? 0;
  return `超过 90 旬的部分已放弃，只补最近的 ${plan.pendingXun} 旬（已略去 ${abandoned} 天）`;
}

/**
 * 补算循环进度文案：“已补算 X 旬，还剩 Y 旬”。
 */
export function formatCatchUpProgress(advancedXun: number, remainingXun: number): string {
  return `已补算 ${advancedXun} 旬，还剩 ${remainingXun} 旬`;
}

/**
 * 补算完成文案：“已补算 X 旬”。
 */
export function formatCatchUpComplete(totalAdvancedXun: number): string {
  return `已补算 ${totalAdvancedXun} 旬`;
}

export const ADVANCE_MODE_VERSION_CONFLICT_MSG = "存档已变化，已刷新，请重试";
export const ADVANCE_MODE_SLOTS_CADENCE_MSG =
  "本存档是按时段推进，改成按天会覆盖原有节律，请在设置里明确选择一个预设后再切换";
export const SLOTS_CADENCE_SELECT_PRESET_HINT = "原档按时段推进，切换请选定预设";

export const CATCH_UP_STALL_ERROR_MSG = "补算未能继续推进，请稍后重试";
export const MAX_CATCH_UP_ITERATIONS = 100;

/**
 * 将保存推进方式接口的错误信息格式化为玩家可读文案。
 */
export function describeAdvanceModeError(status: number, message: string): string {
  if (status === 409) {
    if (message.includes("版本不匹配") || message.includes("VersionConflict")) {
      return ADVANCE_MODE_VERSION_CONFLICT_MSG;
    }
    if (message.includes("覆盖原有节律")) {
      return ADVANCE_MODE_SLOTS_CADENCE_MSG;
    }
  }
  return message || "设置保存失败，请重试";
}

/**
 * 生成推进方式设置写请求的 Idempotency-Key（严格 ≤ 64 字符，服务端要求长度 ≤ 64）。
 * 优先采用 crypto.randomUUID()（36 位）配合固定前缀 "am-"（共 39 位）。
 * 降级方案采用时间戳 36 进制与随机串组合（约 22 位），同样保证 ≤ 64 字符。
 */
export function newAdvanceModeKey(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) {
    return `am-${uuid}`;
  }
  const timestamp = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 12);
  return `am-${timestamp}-${rand}`;
}
