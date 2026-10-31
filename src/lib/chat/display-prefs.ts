/**
 * 对话显示偏好：「显示心声」开关（SPEC §4.9 动作与心理活动第 2 条）。
 *
 * 产品方确认：心理活动默认显示；设置里可关闭，**关闭只隐藏心理活动**，
 * 动作与台词照常显示；保存的原消息一个字节都不改。
 *
 * 存储只用浏览器 `localStorage`（纯显示偏好，不落库、不做迁移、不参与执行）；
 * 读取失败/无存储时按默认「开启」处理。这里把存取与事件抽成纯函数，方便单测。
 */

export const SHOW_INNER_VOICE_STORAGE_KEY = "xchao.chat.show-inner-voice.v1";
/** 同页/跨页通知事件名：聊天窗监听它即时重渲染。 */
export const SHOW_INNER_VOICE_EVENT = "xchao:chat-show-inner-voice";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** 默认开启；只有明确写成 0/false 才关闭。 */
export function readShowInnerVoice(storage: StorageLike | null | undefined): boolean {
  if (!storage) return true;
  try {
    const raw = storage.getItem(SHOW_INNER_VOICE_STORAGE_KEY);
    if (raw === null || raw === undefined) return true;
    return raw !== "0" && raw !== "false";
  } catch {
    return true;
  }
}

/** 写入偏好；写不进去（隐私模式/配额）也不影响本次会话的界面状态。 */
export function writeShowInnerVoice(storage: StorageLike | null | undefined, value: boolean): void {
  if (!storage) return;
  try {
    storage.setItem(SHOW_INNER_VOICE_STORAGE_KEY, value ? "1" : "0");
  } catch {
    // 忽略：纯显示偏好，不值得因此打断对话。
  }
}

/** 浏览器 localStorage 的安全取法（SSR / 禁用 storage 时返回 null）。 */
export function browserStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** 切换后广播给同一页面的其它组件（跨标签页另有原生 storage 事件）。 */
export function notifyShowInnerVoice(value: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(new CustomEvent<boolean>(SHOW_INNER_VOICE_EVENT, { detail: value }));
  } catch {
    // 无 CustomEvent 的环境（测试桩）忽略。
  }
}
