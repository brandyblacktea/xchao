/**
 * 手机键盘下的对话窗口几何（SPEC §4.9 第 5 条）。
 *
 * 这里是**纯函数**：不读 DOM、不碰 React，方便直接把各种视口几何塞进单测。
 * 三条硬规则：
 * 1. `visualViewport` 的 `offsetTop/offsetLeft` **已经包含页面滚动量**，
 *    坐标绝不能再加 `scrollY`（Safari 在键盘/候选栏变化时还会自行平移页面，
 *    再叠加会多偏一个键盘的高度，跑到屏幕外）。
 * 2. 只有 iOS 浏览器、页面未缩放、可见视口比布局高度矮至少 120px（区分键盘与地址栏）、
 *    且不是「添加到主屏幕」的独立窗口这**四条同时成立**时，才在底部多留 44px
 *    给 iOS 表单辅助条；缺一条都不留（避免多余空隙或重复预留）。
 * 3. 键盘收起（高度差不足 120px）时返回 inactive，调用方恢复原布局。
 */

/** 参与布局的 `visualViewport` 几何子集。 */
export interface VisualViewportMetrics {
  offsetTop: number;
  offsetLeft: number;
  width: number;
  height: number;
  /** 页面缩放；iOS 缩放后辅助条预留会失准，所以要求为 1 */
  scale: number;
}

export interface MobileComposerInput {
  /** 对话窗口是否处于移动端布局；桌面端直接不启用 */
  enabled: boolean;
  viewport: VisualViewportMetrics | null;
  /** `window.innerHeight`：键盘弹起前的布局视口高度 */
  layoutViewportHeight: number;
  isIOS: boolean;
  /** 「添加到主屏幕」独立窗口：系统已让开辅助条 */
  isStandalone: boolean;
}

export interface MobileComposerLayout {
  /** 是否把「消息区 + 状态提示 + 输入区」整体贴到可见视口 */
  active: boolean;
  top: number;
  left: number;
  width: number;
  height: number;
  /** 底部额外预留的像素（iOS 表单辅助条） */
  reserveBottom: number;
}

export const INACTIVE_COMPOSER_LAYOUT: MobileComposerLayout = {
  active: false,
  top: 0,
  left: 0,
  width: 0,
  height: 0,
  reserveBottom: 0,
};

/** iOS 键盘上方表单辅助条的高度（不计入 visualViewport）。 */
export const IOS_ACCESSORY_RESERVE = 44;

/** 键盘弹起与地址栏伸缩的分界：可见高度至少矮这么多才算键盘。 */
export const KEYBOARD_MIN_DELTA = 120;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** 按 §4.9 第 5 条计算对话块的定位与预留。 */
export function computeMobileComposerLayout(input: MobileComposerInput): MobileComposerLayout {
  const { enabled, viewport, layoutViewportHeight, isIOS, isStandalone } = input;
  if (!enabled || !viewport) return { ...INACTIVE_COMPOSER_LAYOUT };

  const width = isFiniteNumber(viewport.width) ? Math.max(0, viewport.width) : 0;
  const visibleHeight = isFiniteNumber(viewport.height) ? Math.max(0, viewport.height) : 0;
  const layoutHeight = isFiniteNumber(layoutViewportHeight) ? Math.max(0, layoutViewportHeight) : 0;
  const delta = layoutHeight - visibleHeight;

  // 不足 120px 只可能是地址栏伸缩（或键盘还没完全弹起），不搬对话块。
  if (delta < KEYBOARD_MIN_DELTA) return { ...INACTIVE_COMPOSER_LAYOUT };

  // 四条同时成立才多留 44px：iOS、未缩放、键盘确实弹起（delta≥120）、非独立窗口。
  const reserveBottom =
    isIOS && !isStandalone && viewport.scale === 1 && delta >= KEYBOARD_MIN_DELTA
      ? IOS_ACCESSORY_RESERVE
      : 0;

  return {
    active: true,
    // 注意：这里**不加 scrollY**；offsetTop 已包含滚动与 Safari 的页面平移。
    top: isFiniteNumber(viewport.offsetTop) ? viewport.offsetTop : 0,
    left: isFiniteNumber(viewport.offsetLeft) ? viewport.offsetLeft : 0,
    width,
    height: Math.max(0, visibleHeight - reserveBottom),
    reserveBottom,
  };
}

/** 把布局转成可直接给 React 的定位样式；inactive 时返回 null。 */
export function composerFixedStyle(layout: MobileComposerLayout): {
  position: "fixed";
  top: number;
  left: number;
  width: number;
  height: number;
} | null {
  if (!layout.active) return null;
  return {
    position: "fixed",
    top: layout.top,
    left: layout.left,
    width: layout.width,
    height: layout.height,
  };
}
