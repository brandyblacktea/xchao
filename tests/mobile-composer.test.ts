import { describe, expect, it } from "vitest";

import {
  composerFixedStyle,
  computeMobileComposerLayout,
  INACTIVE_COMPOSER_LAYOUT,
  IOS_ACCESSORY_RESERVE,
  KEYBOARD_MIN_DELTA,
  type MobileComposerInput,
} from "@/lib/ui/mobile-composer";

/**
 * 手机键盘几何（SPEC §4.9 第 5 条）的纯函数单测。
 *
 * 四条 iOS 辅助条预留条件必须**同时**成立；坐标只信 visualViewport，不叠加 scrollY；
 * 键盘收起（高度差不足 120px）时不搬对话块。
 */

function input(overrides: Partial<MobileComposerInput> = {}): MobileComposerInput {
  return {
    enabled: true,
    viewport: { offsetTop: 0, offsetLeft: 0, width: 390, height: 844 - 320, scale: 1 },
    layoutViewportHeight: 844,
    isIOS: true,
    isStandalone: false,
    ...overrides,
  };
}

describe("computeMobileComposerLayout：手机键盘下的对话块定位", () => {
  it("坐标直接用 visualViewport.offsetTop/offsetLeft，不叠加 scrollY", () => {
    const layout = computeMobileComposerLayout(input({
      viewport: { offsetTop: 120, offsetLeft: 30, width: 390, height: 400, scale: 1 },
      layoutViewportHeight: 900,
    }));
    expect(layout.active).toBe(true);
    expect(layout.top).toBe(120);
    expect(layout.left).toBe(30);
    expect(layout.width).toBe(390);
    // 这里如果有「+ scrollY」之类的做法，top 会变成别处；纯函数根本不接收 scrollY。
    expect(layout.top).not.toBe(120 + 500);
  });

  it("iOS 四条件全部满足时，底部才多留 44px 辅助条", () => {
    const layout = computeMobileComposerLayout(input({
      viewport: { offsetTop: 0, offsetLeft: 0, width: 390, height: 424, scale: 1 },
      layoutViewportHeight: 844,
      isIOS: true,
      isStandalone: false,
    }));
    expect(layout.reserveBottom).toBe(IOS_ACCESSORY_RESERVE);
    expect(layout.height).toBe(424 - IOS_ACCESSORY_RESERVE);
  });

  it("缺「是 iOS」一条：不预留 44px", () => {
    const layout = computeMobileComposerLayout(input({ isIOS: false }));
    expect(layout.active).toBe(true);
    expect(layout.reserveBottom).toBe(0);
    expect(layout.height).toBe(844 - 320);
  });

  it("缺「页面未缩放」一条：不预留 44px", () => {
    const layout = computeMobileComposerLayout(input({
      viewport: { offsetTop: 0, offsetLeft: 0, width: 390, height: 424, scale: 1.5 },
    }));
    expect(layout.reserveBottom).toBe(0);
  });

  it("缺「高度差 ≥ 120px」一条：不搬对话块、也不预留", () => {
    const layout = computeMobileComposerLayout(input({
      viewport: { offsetTop: 0, offsetLeft: 0, width: 390, height: 844 - 90, scale: 1 },
    }));
    expect(layout.active).toBe(false);
    expect(layout.reserveBottom).toBe(0);
    expect(layout).toEqual(INACTIVE_COMPOSER_LAYOUT);
  });

  it("缺「非独立窗口」一条：不预留 44px（独立窗口系统已让开）", () => {
    const layout = computeMobileComposerLayout(input({ isStandalone: true }));
    expect(layout.active).toBe(true);
    expect(layout.reserveBottom).toBe(0);
    expect(layout.height).toBe(844 - 320);
  });

  it("Android / 桌面（isIOS=false）：即使高度差很大也不预留", () => {
    const layout = computeMobileComposerLayout(input({
      isIOS: false,
      viewport: { offsetTop: 0, offsetLeft: 0, width: 1280, height: 400, scale: 1 },
      layoutViewportHeight: 800,
    }));
    expect(layout.active).toBe(true);
    expect(layout.reserveBottom).toBe(0);
    expect(layout.height).toBe(400);
  });

  it("键盘收起（高度差不足阈值）时不搬对话块", () => {
    const layout = computeMobileComposerLayout(input({
      viewport: { offsetTop: 0, offsetLeft: 0, width: 390, height: 844, scale: 1 },
    }));
    expect(layout.active).toBe(false);
    expect(KEYBOARD_MIN_DELTA).toBe(120);
  });

  it("对话窗口未启用或没有 visualViewport 时保持 inactive", () => {
    expect(computeMobileComposerLayout(input({ enabled: false }))).toEqual(INACTIVE_COMPOSER_LAYOUT);
    expect(computeMobileComposerLayout(input({ viewport: null }))).toEqual(INACTIVE_COMPOSER_LAYOUT);
  });

  it("样式转换：active 时给 fixed 定位，inactive 时返回 null", () => {
    const active = computeMobileComposerLayout(input());
    expect(composerFixedStyle(active)).toEqual({
      position: "fixed",
      top: 0,
      left: 0,
      width: 390,
      height: active.height,
    });
    expect(composerFixedStyle(INACTIVE_COMPOSER_LAYOUT)).toBeNull();
  });
});
