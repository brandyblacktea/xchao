#!/usr/bin/env tsx
/**
 * 手机横向溢出与表单控件字号的回归量测（2026-10-31 站主反馈）。
 *
 * 两类问题各自量成数字，避免以后只靠肉眼看截图：
 * 1. 超长、不断开的文字（英文、网址、长串破折号）必须能在气泡内任意断行：
 *    单聊/会议的消息区 `scrollWidth === clientWidth`，页面 `documentElement.scrollWidth === 视口宽`；
 * 2. 手机（< lg 断点）下所有可见 input/select/textarea 的计算字号 >= 16px，
 *    否则 iPhone Safari 聚焦时会自动放大页面；桌面 1440 宽保持原字号（这里按 14px 断言）。
 *
 * 会话与会议接口用桩数据（超长文本），不需要模型、不碰线上存档；仍需要一个本机
 * 已 seed 的存档来进入角色页与朝堂页。
 *
 * 用法：
 *   BASE=http://localhost:3000 SAVE=<存档id> CHROME_BIN=/path/to/chrome \
 *     npx tsx scripts/check-mobile-overflow.ts
 *
 * `playwright-core`/`playwright` 是可选依赖（CI 不装浏览器）。可用
 * `PW_REQUIRE_BASE` 指向本机已安装的 playwright 入口，例如：
 *   PW_REQUIRE_BASE=/tmp/xchao-pw/package.json
 *
 * 退出码 0 全过；1 有不符。截图写到 `OUT_DIR`（默认 artifacts/mobile-overflow）。
 */

import { mkdirSync } from "node:fs";

type ChromiumLauncher = {
  launch(opts: { executablePath?: string; headless?: boolean }): Promise<BrowserLike>;
};
interface RouteRequestLike {
  url(): string;
  method(): string;
}
interface RouteLike {
  request(): RouteRequestLike;
  fulfill(opts: { status: number; contentType?: string; body: string }): Promise<void>;
  fallback(): Promise<void>;
}
interface LocatorLike {
  first(): LocatorLike;
  waitFor(opts: { state: string; timeout?: number }): Promise<void>;
  isVisible(): Promise<boolean>;
  click(): Promise<void>;
  count(): Promise<number>;
  innerText(): Promise<string>;
}
interface PageLike {
  goto(url: string, opts?: { waitUntil?: string }): Promise<unknown>;
  waitForSelector(selector: string, opts?: { state?: string; timeout?: number }): Promise<unknown>;
  getByRole(role: string, opts?: { name?: RegExp }): LocatorLike;
  getByTestId(id: string): LocatorLike;
  locator(selector: string): LocatorLike;
  evaluate<T>(fn: () => T): Promise<T>;
  evaluate<T, A>(fn: (arg: A) => T, arg: A): Promise<T>;
  route(pattern: string, handler: (route: RouteLike) => Promise<void>): Promise<void>;
  addInitScript(fn: () => void): Promise<unknown>;
  screenshot(opts: { path: string; fullPage?: boolean }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  close(): Promise<void>;
}
interface BrowserLike {
  newPage(opts?: Record<string, unknown>): Promise<PageLike>;
  close(): Promise<void>;
}

async function loadChromium(): Promise<ChromiumLauncher | null> {
  try {
    const { createRequire } = await import("node:module");
    // 用 createRequire 走运行时解析，不让 tsc 静态解析模块名（CI 不装浏览器）。
    const req = createRequire(process.env.PW_REQUIRE_BASE ?? import.meta.url);
    for (const name of ["playwright-core", "playwright"]) {
      try {
        const mod = req(name) as { chromium?: ChromiumLauncher };
        if (mod.chromium) return mod.chromium;
      } catch {
        // 试下一个名字
      }
    }
    return null;
  } catch {
    return null;
  }
}

export {};

const BASE = process.env.BASE ?? "http://localhost:3000";
const SAVE = process.env.SAVE ?? "";
const CHROME = process.env.CHROME_BIN ?? "/usr/local/bin/google-chrome";
const OUT = process.env.OUT_DIR ?? "artifacts/mobile-overflow";
const VIEWPORT = { width: 390, height: 844 };

const results: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

/** 200 个字符左右、无空格：英文 + 网址 + 长串全角破折号。 */
const LONG_TEXT = `${"loremipsumdolorsitamet".repeat(4)}https://example.com/${"x".repeat(40)}${"—".repeat(30)}${"0123456789".repeat(4)}`;

function conversationPayload(name: string) {
  return {
    ok: true,
    code: 0,
    data: {
      conversation: {
        id: "conv-long", saveId: SAVE, kind: "direct", characterId: "c_long",
        characterName: name, status: "active", summonNo: 1, version: 1,
      },
      character: { key: "c_long", characterId: "c_long", name, turn: 1, posts: [{ post: "首辅·内阁", org: "朝廷" }] },
      messages: [
        {
          id: "m-long-player", role: "player", characterId: null, body: LONG_TEXT,
          seq: 1, summonNo: 1, roundNo: 1, status: "done", error: null,
        },
        {
          id: "m-long", role: "character", characterId: "c_long", body: `（拱手）〔这么长的一段话也要能断行〕${LONG_TEXT}`,
          seq: 2, summonNo: 1, roundNo: 1, status: "done", error: null,
        },
      ],
      rounds: { summonNo: 1, used: 1, limit: 20, canSend: true, mustSummonAgain: false },
      model: { configured: true, taskKey: "npc_chat", settingsPath: "/settings/llm" },
    },
  };
}

function meetingPayload() {
  return {
    ok: true,
    code: 0,
    data: {
      meeting: {
        id: "m-long", saveId: SAVE, kind: "meeting", title: "长发言溢出验收", agenda: "验证长文字不撑破页面",
        orgRevision: 1, status: "active", version: 1,
        createdAt: "2026-10-31T01:00:00.000Z", updatedAt: "2026-10-31T01:10:00.000Z",
      },
      participants: [{
        id: "p-long", characterId: "c_long", characterName: "秦惊鸿",
        posts: [{ post: "首辅·内阁", org: "朝廷" }], orgRevision: 1, status: "joined",
        joinedAt: "2026-10-31T01:00:00.000Z", leftAt: null,
        currentPosts: [{ post: "首辅·内阁", org: "朝廷" }], departed: false,
      }],
      rounds: [{
        id: "r-long", roundNo: 1, status: "done", queue: ["c_long"], cursor: 1, maxCalls: 1, remaining: 0,
        createdAt: "2026-10-31T01:01:00.000Z", updatedAt: "2026-10-31T01:02:00.000Z",
      }],
      messages: [{
        id: "mm-long", role: "character", characterId: "c_long", characterName: "秦惊鸿",
        body: `（拱手）〔这么长的一段发言也要能断行〕${LONG_TEXT}`,
        seq: 1, roundNo: 1, status: "done", error: null, createdAt: "2026-10-31T01:01:30.000Z",
      }],
      summary: null,
      resolutions: [],
      currentRound: null,
      model: { npcChat: true, meetingSummary: true, settingsPath: "/settings/llm" },
    },
  };
}

async function newPage(browser: BrowserLike): Promise<PageLike> {
  const page = await browser.newPage({
    viewport: VIEWPORT,
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  });
  // 隐藏 Next dev 的悬浮指示器，避免截图里出现开发工具圆点。
  await page.addInitScript(() => {
    window.addEventListener("DOMContentLoaded", () => {
      const style = document.createElement("style");
      style.textContent = "nextjs-portal{display:none!important}";
      document.head.appendChild(style);
    });
  });
  const json = (body: unknown): string => JSON.stringify(body);
  await page.route("**/api/saves/*/characters/*/conversation**", async (route) => {
    if (route.request().method() === "GET") {
      const url = new URL(route.request().url());
      const name = decodeURIComponent(url.pathname.split("/characters/")[1]?.split("/")[0] ?? "秦惊鸿");
      await route.fulfill({ status: 200, contentType: "application/json", body: json(conversationPayload(name)) });
      return;
    }
    await route.fallback();
  });
  await page.route(`**/api/saves/${SAVE}/meetings`, async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({ status: 200, contentType: "application/json", body: json({ ok: true, code: 0, data: [meetingPayload().data] }) });
      return;
    }
    await route.fallback();
  });
  await page.route(`**/api/saves/${SAVE}/meetings/m-long`, async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({ status: 200, contentType: "application/json", body: json(meetingPayload()) });
      return;
    }
    await route.fallback();
  });
  return page;
}

async function openSidebar(page: PageLike): Promise<void> {
  const toggle = page.getByRole("button", { name: /选择部门与成员/ });
  for (let i = 0; i < 40; i += 1) {
    await toggle.click();
    if (await page.locator("[data-character-id]").first().isVisible().catch(() => false)) return;
    await page.waitForTimeout(250);
  }
  throw new Error("移动端左栏没有展开");
}

async function selectFirstMember(page: PageLike): Promise<void> {
  const button = page.locator("[data-character-id]").first();
  await button.waitFor({ state: "visible", timeout: 60_000 });
  for (let i = 0; i < 40; i += 1) {
    await button.click();
    if (await page.getByTestId("open-chat").isVisible().catch(() => false)) return;
    await page.waitForTimeout(250);
  }
  throw new Error("选择成员后人物详情没有出现");
}

async function openChat(page: PageLike): Promise<void> {
  await page.goto(`${BASE}/court/${SAVE}/characters`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('section[aria-label="角色详情"]', { timeout: 120_000 });
  await openSidebar(page);
  await selectFirstMember(page);
  await page.getByTestId("open-chat").click();
  await page.getByTestId("chat-messages").waitFor({ state: "visible", timeout: 60_000 });
}

async function openMeeting(page: PageLike): Promise<void> {
  await page.goto(`${BASE}/court/${SAVE}/characters`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('section[aria-label="角色详情"]', { timeout: 120_000 });
  await openSidebar(page);
  const button = page.getByRole("button", { name: /长发言溢出验收/ });
  await button.waitFor({ state: "visible", timeout: 60_000 });
  await button.click();
  await page.waitForSelector('section[aria-label^="会议："]', { timeout: 60_000 });
  await page.getByTestId("meeting-messages").waitFor({ state: "visible", timeout: 60_000 });
}

/** 量一个元素（或 document）的宽度；用于断言没有横向溢出。 */
async function widths(page: PageLike, selector: string): Promise<{ scroll: number; client: number; doc: number }> {
  return page.evaluate((sel: string) => {
    const el = document.querySelector(sel) as HTMLElement | null;
    return {
      scroll: el ? el.scrollWidth : -1,
      client: el ? el.clientWidth : -1,
      doc: document.documentElement.scrollWidth,
    };
  }, selector);
}

async function visibleControlFonts(
  page: PageLike,
): Promise<{ tag: string; type: string; size: number; expected: number; label: string }[]> {
  return page.evaluate(() => {
    const nodes = Array.from(document.querySelectorAll("input, select, textarea")) as HTMLInputElement[];
    return nodes
      .filter((el) => {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
      })
      .map((el) => {
        // 桌面「改前字号」= 组件自己声明的 Tailwind 字号；没写 text-* 的按浏览器默认 16px。
        const byClass: Record<string, number> = { "text-xs": 12, "text-sm": 14, "text-base": 16, "text-lg": 18, "text-xl": 20 };
        const classFont = Object.keys(byClass).find((name) => el.classList.contains(name));
        // 复选框/单选框等不输入文字的控件不触发 iOS 缩放；桌面按浏览器默认 14px 记录。
        const type = (el.getAttribute("type") ?? "").toLowerCase();
        const nonText = ["checkbox", "radio", "submit", "button", "reset", "range", "color", "file", "hidden"].includes(type);
        return {
          tag: el.tagName.toLowerCase(),
          type,
          size: Number.parseFloat(window.getComputedStyle(el).fontSize),
          expected: nonText ? 14 : classFont ? byClass[classFont]! : 16,
          label: el.getAttribute("aria-label") ?? el.getAttribute("placeholder") ?? el.name ?? "",
        };
      });
  });
}

/** 等页面上的表单控件挂载（设置页/角色页都是客户端异步取数据）。 */
async function waitForControls(page: PageLike): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    const fonts = await visibleControlFonts(page);
    if (fonts.length > 0) return;
    await page.waitForTimeout(250);
  }
}

async function checkMobileFonts(page: PageLike, label: string): Promise<void> {
  const fonts = await visibleControlFonts(page);
  const small = fonts.filter((f) => f.size < 16);
  check(`${label}：手机所有可见输入控件字号 >= 16px`, fonts.length > 0 && small.length === 0,
    fonts.length === 0
      ? "没有量到任何可见控件（页面可能没渲染完）"
      : small.length === 0
        ? `${fonts.length} 个控件，最小 ${Math.min(...fonts.map((f) => f.size))}px`
        : JSON.stringify(small));
}

async function checkDesktopFonts(page: PageLike, label: string): Promise<void> {
  const fonts = await visibleControlFonts(page);
  // 桌面不应用手机的 16px 规则：每个控件的计算字号应与组件声明的 Tailwind 字号一致（改前就是这样）。
  const changed = fonts.filter((f) => f.size !== f.expected);
  check(`${label}：桌面 1440 宽输入控件字号不变（与组件声明一致）`, fonts.length > 0 && changed.length === 0,
    fonts.length === 0 ? "没有量到任何可见控件（页面可能没渲染完）" : changed.length === 0 ? `${fonts.length} 个控件` : JSON.stringify(changed));
}

async function main(): Promise<void> {
  if (!SAVE) throw new Error("须给 SAVE（存档 id）");
  const chromium = await loadChromium();
  if (!chromium) {
    console.log("SKIP  手机横向溢出量测  — 未找到 playwright-core/playwright（本机量测用：npm i -D playwright-core）");
    console.log("\n没有跑过，不能算通过。");
    process.exit(0);
  }
  mkdirSync(OUT, { recursive: true });
  console.log(`长文本长度：${LONG_TEXT.length} 字符（要求约 200，无空格）`);
  if (LONG_TEXT.length < 200) throw new Error("长文本不足 200 字符");

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  try {
    // ── 手机 390×844 ──
    const page = await newPage(browser);

    // 角色页：默认（侧栏收起）与展开侧栏都不能横向溢出
    await page.goto(`${BASE}/court/${SAVE}/characters`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('section[aria-label="角色详情"]', { timeout: 120_000 });
    const collapsed = await widths(page, "body");
    check("角色页（侧栏收起）：页面无横向滚动", collapsed.doc === VIEWPORT.width, `doc ${collapsed.doc}`);
    await openSidebar(page);
    const expanded = await widths(page, "body");
    check("角色页（展开侧栏）：页面无横向滚动", expanded.doc === VIEWPORT.width, `doc ${expanded.doc}`);
    checkMobileFonts(page, "角色页");

    // 详情
    await selectFirstMember(page);
    const detail = await widths(page, "body");
    check("角色详情：页面无横向滚动", detail.doc === VIEWPORT.width, `doc ${detail.doc}`);

    // 悬浮对话窗 + 长消息
    await page.getByTestId("open-chat").click();
    await page.getByTestId("chat-messages").waitFor({ state: "visible", timeout: 60_000 });
    await page.waitForTimeout(400);
    const chat = await widths(page, '[data-testid="chat-messages"]');
    check("单聊消息区：scrollWidth === clientWidth", chat.scroll === chat.client, `${chat.scroll} / ${chat.client}`);
    check("悬浮对话窗：页面无横向滚动", chat.doc === VIEWPORT.width, `doc ${chat.doc}`);
    check("单聊长消息确实渲染在气泡里（角色与玩家各一条）",
      (await page.getByTestId("chat-messages").innerText()).split(LONG_TEXT.slice(0, 40)).length >= 3);
    await page.screenshot({ path: `${OUT}/mobile-chat-long.png` });
    console.log(`SHOT  ${OUT}/mobile-chat-long.png`);

    // 会议 + 长发言
    await openMeeting(page);
    const meeting = await widths(page, '[data-testid="meeting-messages"]');
    check("会议消息区：scrollWidth === clientWidth", meeting.scroll === meeting.client, `${meeting.scroll} / ${meeting.client}`);
    check("会议面板：页面无横向滚动", meeting.doc === VIEWPORT.width, `doc ${meeting.doc}`);
    check("会议长发言确实渲染在气泡里",
      (await page.getByTestId("meeting-messages").innerText()).includes(LONG_TEXT.slice(0, 40)));
    await page.screenshot({ path: `${OUT}/mobile-meeting-long.png` });
    console.log(`SHOT  ${OUT}/mobile-meeting-long.png`);

    // 其它页面的表单控件字号（手机 >= 16px）
    for (const [label, path] of [
      ["朝堂首页", `/court/${SAVE}`],
      ["起居注", `/court/${SAVE}/annals`],
      ["设置页", `/settings/llm`],
    ] as const) {
      await page.goto(`${BASE}${path}`, { waitUntil: "domcontentloaded" });
      await waitForControls(page);
      await checkMobileFonts(page, label);
    }
    await page.close();

    // ── 桌面 1440×1000：字号与改前一致（14px），全局 16px 规则只在窄屏生效 ──
    const desktop = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    for (const [label, path] of [
      ["角色页", `/court/${SAVE}/characters`],
      ["朝堂首页", `/court/${SAVE}`],
      ["起居注", `/court/${SAVE}/annals`],
      ["设置页", `/settings/llm`],
    ] as const) {
      await desktop.goto(`${BASE}${path}`, { waitUntil: "domcontentloaded" });
      await waitForControls(desktop);
      await checkDesktopFonts(desktop, label);
    }
    await desktop.close();
  } finally {
    await browser.close();
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} 通过`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error("FAILED:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
