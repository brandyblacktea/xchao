#!/usr/bin/env tsx
/**
 * 归档恢复后的**页面**验收（审阅 R17-1 的界面侧）。
 *
 * 为什么要有：数据侧「图库 2 套、当前是朝服、字节长度对得上」都通了，不代表
 * 页面真的把图渲染出来了。这条用无头 Chrome 打开恢复出来的存档，量三件事：
 *
 * 1. 人物详情里是**真实的 `<img>`**，`naturalWidth/Height` 是图片自身的尺寸
 *    （不是占位块），比例仍是 2:3；
 * 2. 形象管理里列出**两套**缩略图，且「当前」标在正确的那套上；
 * 3. 每张缩略图也都能加载（`complete === true` 且 `naturalWidth > 0`）。
 *
 * 用法：
 *   BASE=http://localhost:3000 SAVE=<恢复出的新档 id> NAME=苏婉诗 \
 *     npx tsx scripts/check-portrait-restored-page.ts
 *
 * 需要本机 Chrome 与 playwright-core（可选依赖，缺了就 SKIP）。
 * 退出码 0 全过；1 有失败。
 */

import { createRequire } from "node:module";

type LocatorLike = {
  first(): LocatorLike;
  waitFor(opts: { state: string; timeout?: number }): Promise<void>;
  isVisible(): Promise<boolean>;
  click(): Promise<void>;
  count(): Promise<number>;
};
type PageLike = {
  goto(url: string, opts?: { waitUntil?: string }): Promise<unknown>;
  evaluate<T>(fn: () => T): Promise<T>;
  locator(selector: string, opts?: { hasText?: string | RegExp }): LocatorLike;
  waitForTimeout(ms: number): Promise<void>;
  screenshot(opts: { path: string; fullPage?: boolean }): Promise<unknown>;
  close(): Promise<void>;
};
type BrowserLike = {
  newPage(opts?: Record<string, unknown>): Promise<PageLike>;
  close(): Promise<void>;
};
type Chromium = { launch(opts: Record<string, unknown>): Promise<BrowserLike> };

function loadChromium(): Chromium | null {
  try {
    // createRequire 走运行时解析：tsc 不去看这个模块名（CI 里没装也不会红）
    const req = createRequire(import.meta.url);
    return (req("playwright-core") as { chromium?: Chromium }).chromium ?? null;
  } catch {
    return null;
  }
}

const BASE = process.env.BASE ?? "http://localhost:3000";
const SAVE = process.env.SAVE ?? "";
const NAME = process.env.NAME ?? "苏婉诗";
const OUT = process.env.OUT_DIR ?? "artifacts/p2-restore";

const results: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

async function main(): Promise<void> {
  if (!SAVE) throw new Error("须给 SAVE（恢复出的新档 id）");
  const chromium = loadChromium();
  if (!chromium) {
    console.log("SKIP  归档恢复页面验收  — 未安装 playwright-core（本机：npm i -D playwright-core）");
    console.log("\n没有跑过，不能算通过。");
    process.exit(0);
  }

  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN ?? "/usr/local/bin/google-chrome", headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await page.goto(`${BASE}/court/${SAVE}/characters`, { waitUntil: "networkidle" });
    const btn = page.locator("aside button", { hasText: NAME }).first();
    await btn.waitFor({ state: "visible", timeout: 20_000 });
    await btn.click();
    // 等立绘真的加载完（自然尺寸是图片自身尺寸，占位块没有）
    await page.waitForTimeout(2500);

    const detail = await page.evaluate(() => {
      const img = document.querySelector<HTMLImageElement>('section[aria-label="角色详情"] img');
      if (!img) return null;
      const r = img.getBoundingClientRect();
      return {
        src: img.getAttribute("src"),
        naturalW: img.naturalWidth,
        naturalH: img.naturalHeight,
        complete: img.complete,
        w: Math.round(r.width),
        h: Math.round(r.height),
        aspect: Number((r.width / r.height).toFixed(3)),
        alt: img.getAttribute("alt") ?? "",
      };
    });
    check("恢复档：人物详情里是真实 <img>（不是占位块）", Boolean(detail), detail ? detail.src ?? "" : "找不到 img");
    if (detail) {
      check("图片真的加载了（naturalWidth/Height > 0 且 complete）",
        detail.naturalW > 0 && detail.naturalH > 0 && detail.complete,
        `${detail.naturalW}×${detail.naturalH} complete=${detail.complete}`);
      check("图片自身就是 2:3（600×900 那一类）",
        Math.abs(detail.naturalW / detail.naturalH - 2 / 3) < 0.02,
        `${detail.naturalW}×${detail.naturalH} = ${(detail.naturalW / detail.naturalH).toFixed(3)}`);
      check("渲染比例仍是 2:3（没被拉伸）", Math.abs(detail.aspect - 0.667) < 0.02, `aspect=${detail.aspect}`);
      check("alt 里带人物名与标签", detail.alt.includes(NAME) && detail.alt.includes("·"), detail.alt);
    }

    // 形象管理：两套缩略图 + 当前标对
    const thumbs = await page.evaluate(() => {
      const section = document.querySelector<HTMLElement>('section[aria-label$="形象管理"]');
      if (!section) return null;
      const imgs = [...section.querySelectorAll<HTMLImageElement>("img")];
      const items = [...section.querySelectorAll<HTMLLIElement>("li")];
      return {
        imgCount: imgs.length,
        loaded: imgs.filter((i) => i.complete && i.naturalWidth > 0).length,
        labels: items.map((li) => (li.textContent ?? "").replace(/\s+/g, "")),
      };
    });
    check("形象管理区存在", thumbs !== null);
    if (thumbs) {
      check("列出两套形象", thumbs.labels.length === 2, thumbs.labels.join(" | "));
      check("两张缩略图都加载成功", thumbs.imgCount === 2 && thumbs.loaded === 2,
        `img=${thumbs.imgCount} loaded=${thumbs.loaded}`);
      const currentIdx = thumbs.labels.findIndex((l) => l.includes("当前"));
      check("恰好一套标着「当前」", thumbs.labels.filter((l) => l.includes("当前")).length === 1,
        `index=${currentIdx}`);
      check("当前标在「朝服」那套上（与源档一致）",
        currentIdx >= 0 && thumbs.labels[currentIdx]!.includes("朝服"),
        thumbs.labels[currentIdx] ?? "(没有)");
    }

    await page.screenshot({ path: `${OUT}/01-restored-detail.png`, fullPage: false });
    await page.close();
  } finally {
    await browser.close();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，${failed.length} 未过` : ""}`);
  process.exit(failed.length === 0 ? 0 : 1);
}

void main();
