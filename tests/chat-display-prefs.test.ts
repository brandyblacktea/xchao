import { describe, expect, it } from "vitest";

import {
  readShowInnerVoice,
  SHOW_INNER_VOICE_EVENT,
  SHOW_INNER_VOICE_STORAGE_KEY,
  writeShowInnerVoice,
  type StorageLike,
} from "@/lib/chat/display-prefs";

/**
 * 「显示心声」偏好的纯函数（SPEC §4.9）。
 *
 * 默认开启；只有明确写成 0/false 才关闭；storage 缺失/抛错时也按默认开启，
 * 不让「读不到偏好」变成「吞掉心理活动」。
 */

function memoryStorage(initial: Record<string, string> = {}): StorageLike & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem(key) {
      return key in data ? data[key]! : null;
    },
    setItem(key, value) {
      data[key] = value;
    },
  };
}

describe("显示心声偏好", () => {
  it("默认开启（键不存在 / storage 不可用都按开启）", () => {
    expect(readShowInnerVoice(memoryStorage())).toBe(true);
    expect(readShowInnerVoice(null)).toBe(true);
    expect(readShowInnerVoice(undefined)).toBe(true);
  });

  it("写成 0 或 false 才关闭，其它值仍按开启处理", () => {
    expect(readShowInnerVoice(memoryStorage({ [SHOW_INNER_VOICE_STORAGE_KEY]: "0" }))).toBe(false);
    expect(readShowInnerVoice(memoryStorage({ [SHOW_INNER_VOICE_STORAGE_KEY]: "false" }))).toBe(false);
    expect(readShowInnerVoice(memoryStorage({ [SHOW_INNER_VOICE_STORAGE_KEY]: "1" }))).toBe(true);
    expect(readShowInnerVoice(memoryStorage({ [SHOW_INNER_VOICE_STORAGE_KEY]: "true" }))).toBe(true);
  });

  it("写入后可读回；写失败不抛错（只影响显示偏好）", () => {
    const storage = memoryStorage();
    writeShowInnerVoice(storage, false);
    expect(storage.data[SHOW_INNER_VOICE_STORAGE_KEY]).toBe("0");
    expect(readShowInnerVoice(storage)).toBe(false);
    writeShowInnerVoice(storage, true);
    expect(readShowInnerVoice(storage)).toBe(true);

    const throwing: StorageLike = {
      getItem: () => { throw new Error("storage disabled"); },
      setItem: () => { throw new Error("storage disabled"); },
    };
    expect(readShowInnerVoice(throwing)).toBe(true);
    expect(() => writeShowInnerVoice(throwing, false)).not.toThrow();
  });

  it("存储键与通知事件名稳定（设置页与聊天窗共用）", () => {
    expect(SHOW_INNER_VOICE_STORAGE_KEY).toBe("xchao.chat.show-inner-voice.v1");
    expect(SHOW_INNER_VOICE_EVENT).toBe("xchao:chat-show-inner-voice");
  });
});
