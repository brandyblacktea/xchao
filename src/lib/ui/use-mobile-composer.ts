/**
 * 手机键盘监听（SPEC §4.9 第 5 条）。
 *
 * 只负责「监听 visualViewport / 窗口变化 → 调纯函数 → 返回布局」，并保证
 * 关闭对话或离开页面时清掉定位与所有监听、恢复原样。
 */
"use client";

import { useEffect, useState } from "react";

import {
  computeMobileComposerLayout,
  INACTIVE_COMPOSER_LAYOUT,
  type MobileComposerLayout,
  type VisualViewportMetrics,
} from "./mobile-composer";

/** 是否 iOS 浏览器（含桌面 UA 的触屏 iPad，iPadOS 13+ 的常见形态）。 */
export function isIOSBrowser(userAgent: string, maxTouchPoints: number): boolean {
  if (/iP(hone|ad|od)/.test(userAgent)) return true;
  return /Macintosh/.test(userAgent) && maxTouchPoints > 1;
}

/** 是否「添加到主屏幕」的独立窗口模式（独立窗口不需要再留 iOS 辅助条）。 */
export function isStandaloneDisplay(): boolean {
  if (typeof window === "undefined") return false;
  try {
    if (window.matchMedia("(display-mode: standalone)").matches) return true;
  } catch {
    // 老浏览器没有 matchMedia 时继续看 navigator.standalone
  }
  return Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
}

function readViewport(): VisualViewportMetrics | null {
  const vv = typeof window !== "undefined" ? window.visualViewport : null;
  if (!vv) return null;
  return {
    offsetTop: vv.offsetTop,
    offsetLeft: vv.offsetLeft,
    width: vv.width,
    height: vv.height,
    scale: vv.scale,
  };
}

/**
 * 监听手机键盘并返回对话块布局。
 *
 * `enabled` 由对话窗口控制：只有窗口打开时才挂监听；窗口关闭后立刻恢复 inactive
 * 并移除所有监听（`visualViewport` 的 resize/scroll、窗口 resize、方向变化）。
 */
export function useMobileComposer(enabled: boolean): MobileComposerLayout {
  const [layout, setLayout] = useState<MobileComposerLayout>(INACTIVE_COMPOSER_LAYOUT);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") {
      setLayout(INACTIVE_COMPOSER_LAYOUT);
      return;
    }

    const measure = (): void => {
      setLayout(computeMobileComposerLayout({
        enabled,
        viewport: readViewport(),
        layoutViewportHeight: window.innerHeight,
        isIOS: isIOSBrowser(navigator.userAgent, navigator.maxTouchPoints ?? 0),
        isStandalone: isStandaloneDisplay(),
      }));
    };

    measure();
    const vv = window.visualViewport;
    vv?.addEventListener("resize", measure);
    vv?.addEventListener("scroll", measure);
    window.addEventListener("resize", measure);
    window.addEventListener("orientationchange", measure);

    return () => {
      vv?.removeEventListener("resize", measure);
      vv?.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
      window.removeEventListener("orientationchange", measure);
      // 离开页面/收起键盘：清除定位，恢复原布局。
      setLayout(INACTIVE_COMPOSER_LAYOUT);
    };
  }, [enabled]);

  return layout;
}
