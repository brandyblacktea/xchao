"use client";

import { useEffect, useState } from "react";

import {
  browserStorage,
  readShowInnerVoice,
  SHOW_INNER_VOICE_EVENT,
  SHOW_INNER_VOICE_STORAGE_KEY,
} from "./display-prefs";

/**
 * 「显示心声」设置（SPEC §4.9）：默认开启，订阅同页切换与跨标签页变化。
 *
 * 单聊与会议面板共用这一个 hook，保证两处读的是同一份偏好；它只影响心理活动
 * 的显示，保存的原消息不改。
 */
export function useShowInnerVoice(): boolean {
  const [showInnerVoice, setShowInnerVoice] = useState(true);

  useEffect(() => {
    const storage = browserStorage();
    setShowInnerVoice(readShowInnerVoice(storage));
    const onStorage = (event: StorageEvent): void => {
      if (event.key === SHOW_INNER_VOICE_STORAGE_KEY) setShowInnerVoice(readShowInnerVoice(storage));
    };
    const onCustom = (event: Event): void => {
      const detail = (event as CustomEvent<boolean>).detail;
      if (typeof detail === "boolean") setShowInnerVoice(detail);
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(SHOW_INNER_VOICE_EVENT, onCustom);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(SHOW_INNER_VOICE_EVENT, onCustom);
    };
  }, []);

  return showInnerVoice;
}
