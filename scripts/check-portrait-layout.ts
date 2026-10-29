#!/usr/bin/env tsx
/**
 * 立绘布局的可复现量测（审阅 F1）。
 *
 * 为什么写成脚本而不是只靠人工截图：审阅量出的是**具体数字**——
 * 「立绘入口与聊天框 x 相同、上下排列，顶部相差 411px」「桌面没并列」。
 * 数字能被脚本重复量，就能变成长期回归；截图不能。
 *
 * 量四件事：
 * 1. 桌面 1440×1000：立绘在左、聊天在右（`imgLeftOfChat`）；
 * 2. 两栏**同顶**（top 差 < 8px）且**同高**（高差 < 8px）；
 * 3. 立绘比例仍是 2:3（`aspect ≈ 0.667`）；
 * 4. 手机 390×844：无横向溢出，且「收起立绘」按钮可见、点后立绘图消失。
 *
 * 用法：
 *   BASE=http://localhost:3000 SAVE=<id> npx tsx scripts/check-portrait-layout.ts
 *
 * 需要本机 Chrome（`/usr/local/bin/google-chrome`）与 playwright-core。
 * 退出码 0 全过；1 有不符。
 */

/**
 * `playwright-core` 是**可选**依赖（只有本机量布局时才需要；CI 里不装，
 * 也不该为了一个量测脚本把整个浏览器塞进构建）。
 *
 * 所以用运行时动态 import：缺失时明确 SKIP 并说明怎么装，
 * 而不是在 `tsc --noEmit` 阶段报 `Cannot find module` —— 那会让 CI 红在
 * 一个与产品无关的脚本上（本 PR 第一版就是这样红的）。
 */
type ChromiumLauncher = {
  launch(opts: { executablePath?: string; headless?: boolean }): Promise<BrowserLike>;
};
interface PageLike {
  goto(url: string, opts?: { waitUntil?: string }): Promise<unknown>;
  evaluate<T>(fn: () => T): Promise<T>;
  locator(selector: string, opts?: { hasText?: string | RegExp }): LocatorLike;
  waitForTimeout(ms: number): Promise<void>;
  screenshot(opts: { path: string; fullPage?: boolean }): Promise<unknown>;
  close(): Promise<void>;
}
interface LocatorLike {
  first(): LocatorLike;
  waitFor(opts: { state: string; timeout?: number }): Promise<void>;
  isVisible(): Promise<boolean>;
  click(): Promise<void>;
  count(): Promise<number>;
}
interface BrowserLike {
  newPage(opts?: Record<string, unknown>): Promise<PageLike>;
  close(): Promise<void>;
}

async function loadChromium(): Promise<ChromiumLauncher | null> {
  try {
    // 用 `createRequire` 走运行时解析，**不让 tsc 静态解析这个模块名**。
    // 写成 `await import("playwright-core")` 时 tsc 仍会去解析模块，
    // 没装就是 `TS2307 Cannot find module`——CI 上真实红了两次。
    const { createRequire } = await import("node:module");
    const req = createRequire(import.meta.url);
    const mod = req("playwright-core") as { chromium?: ChromiumLauncher };
    return mod.chromium ?? null;
  } catch {
    return null;
  }
}

/** 让这个文件是模块：没有 import/export 的脚本会共享全局作用域，
 *  与其他脚本里的同名 `const` 冲突（CI 上真实红了）。 */
export {};

const BASE = process.env.BASE ?? "http://localhost:3000";
const SAVE = process.env.SAVE ?? "";
const CHROME = process.env.CHROME_BIN ?? "/usr/local/bin/google-chrome";
const OUT = process.env.OUT_DIR ?? "artifacts/p2-layout";

const results: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

/** 打开角色页并选中某个角色（点左栏里的名字按钮）。 */
async function openCharacter(page: PageLike, name: string): Promise<void> {
  await page.goto(`${BASE}/court/${SAVE}/characters`, { waitUntil: "networkidle" });
  // 窄屏左栏默认收起，要先点「选择部门与成员」把它打开
  const openSidebar = page.locator("button", { hasText: "选择部门与成员" });
  if ((await openSidebar.count()) > 0 && await openSidebar.first().isVisible()) {
    await openSidebar.first().click();
    await page.waitForTimeout(200);
  }
  const btn = page.locator("aside button", { hasText: name }).first();
  await btn.waitFor({ state: "visible", timeout: 15_000 });
  await btn.click();
  // 等详情区出现（立绘或占位都行）
  await page.locator('section[aria-label="角色详情"]').waitFor({ state: "visible", timeout: 15_000 });
  // 验收fixture有图，须等形象接口完成；固定600ms会把加载中的占位误判为布局失败。
  await page.locator('section[aria-label="角色详情"] img').first().waitFor({ state: "visible", timeout: 15_000 });
}

async function main(): Promise<void> {
  if (!SAVE) throw new Error("须给 SAVE（存档 id）");
  const chromium = await loadChromium();
  if (!chromium) {
    console.log("SKIP  立绘布局量测  — 未安装 playwright-core（本机量布局用：npm i -D playwright-core）");
    console.log("\n没有跑过，不能算通过。");
    process.exit(0);
  }
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });

  try {
    // ── 桌面 1440×1000 ──
    const desktop = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await openCharacter(desktop, "苏婉诗");

    const desktopBox = await desktop.evaluate(() => {
      const img = document.querySelector<HTMLImageElement>('section[aria-label="角色详情"] img');
      const chat = document.querySelector<HTMLElement>('section[aria-label$="单聊"]');
      if (!img || !chat) return null;
      const a = img.getBoundingClientRect();
      const b = chat.getBoundingClientRect();
      return {
        img: { top: Math.round(a.top), left: Math.round(a.left), right: Math.round(a.right), w: Math.round(a.width), h: Math.round(a.height) },
        chat: { top: Math.round(b.top), left: Math.round(b.left), w: Math.round(b.width), h: Math.round(b.height) },
        aspect: Number((a.width / a.height).toFixed(3)),
      };
    });
    if (!desktopBox) throw new Error("桌面上找不到立绘或聊天面板（是不是还没选人物？）");

    check(
      "F1 桌面：立绘在左、聊天在右（并列）",
      desktopBox.img.right <= desktopBox.chat.left + 4,
      `imgRight=${desktopBox.img.right} chatLeft=${desktopBox.chat.left}`,
    );
    check(
      "F1 桌面：两栏同顶",
      Math.abs(desktopBox.img.top - desktopBox.chat.top) < 8,
      `imgTop=${desktopBox.img.top} chatTop=${desktopBox.chat.top}`,
    );
    check(
      "F1 桌面：两栏同高",
      Math.abs(desktopBox.img.h - desktopBox.chat.h) < 8,
      `imgH=${desktopBox.img.h} chatH=${desktopBox.chat.h}`,
    );
    check(
      "F1 桌面：立绘比例仍是 2:3（0.667）",
      Math.abs(desktopBox.aspect - 0.667) < 0.02,
      `aspect=${desktopBox.aspect}`,
    );
    // 桌面不该**看见**「收起立绘」（那是窄屏入口）。注意用 isVisible 而不是 count：
    // 元素在 DOM 里但被 `lg:hidden` 藏住，count 仍 >0，那是正确的实现方式。
    const collapseOnDesktop = desktop.locator("button", { hasText: "收起立绘" });
    const visibleOnDesktop = (await collapseOnDesktop.count()) > 0
      && await collapseOnDesktop.first().isVisible();
    check("F1 桌面：看不见「收起立绘」（窄屏入口不该出现在宽屏）", !visibleOnDesktop,
      `DOM 里有 ${await collapseOnDesktop.count()} 个，可见=${visibleOnDesktop}`);

    await desktop.screenshot({ path: `${OUT}/01-desktop.png`, fullPage: true });
    await desktop.close();

    // ── 手机 390×844 ──
    const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await openCharacter(mobile, "苏婉诗");

    const overflow = await mobile.evaluate(() => ({
      scrollW: document.documentElement.scrollWidth,
      clientW: document.documentElement.clientWidth,
    }));
    check(
      "F1 手机：无横向溢出",
      overflow.scrollW <= overflow.clientW + 1,
      `scrollWidth=${overflow.scrollW} clientWidth=${overflow.clientW}`,
    );

    const collapseBtn = mobile.locator("button", { hasText: "收起立绘" });
    const hasCollapse = (await collapseBtn.count()) > 0;
    check("F1 手机：有「收起立绘」按钮", hasCollapse);
    await mobile.screenshot({ path: `${OUT}/03-mobile.png`, fullPage: true });

    if (hasCollapse) {
      // 只数**详情区顶部那张主立绘**：形象管理里的缩略图也是 <img>，
      // 数全部会被它干扰（收起主立绘后缩略图当然还在）。
      // 用 isVisible 而不是 count：收起用的是 `hidden`（`display:none`），
      // 元素仍在 DOM 里，count 永远 >0。要验的是「玩家看不见了」。
      const mainPortrait = mobile.locator('section[aria-label="角色详情"] button[aria-label^="与"][aria-label$="对话"] img');
      const visibleBefore = (await mainPortrait.count()) > 0 && await mainPortrait.first().isVisible();
      await collapseBtn.first().click();
      await mobile.waitForTimeout(300);
      const visibleAfter = (await mainPortrait.count()) > 0 && await mainPortrait.first().isVisible();
      check(
        "F1 手机：收起后主立绘看不见",
        visibleBefore && !visibleAfter,
        `收起前可见=${visibleBefore}，收起后可见=${visibleAfter}`,
      );
      // 聊天面板必须还在
      const chatStill = await mobile.locator('section[aria-label$="单聊"]').count();
      check("F1 手机：收起立绘后聊天面板仍在", chatStill > 0);
      await mobile.screenshot({ path: `${OUT}/04-collapsed.png`, fullPage: true });

      const expandBtn = mobile.locator("button", { hasText: "展开立绘" });
      const hasExpand = (await expandBtn.count()) > 0;
      check("F1 手机：有「展开立绘」按钮", hasExpand);
      if (hasExpand) {
        await expandBtn.first().click();
        await mobile.waitForTimeout(300);
        const visibleBack = (await mainPortrait.count()) > 0 && await mainPortrait.first().isVisible();
        check("F1 手机：展开后立绘回来", visibleBack, `展开后可见=${visibleBack}`);
        await mobile.screenshot({ path: `${OUT}/05-expanded.png`, fullPage: true });
      }
    }
    await mobile.close();
  } finally {
    await browser.close();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，${failed.length} 未过` : ""}`);
  process.exit(failed.length === 0 ? 0 : 1);
}

void main();
