import { execSync } from "node:child_process";
import { mkdirSync, writeFileSync, statSync } from "node:fs";
import path from "node:path";

const OUT_DIR = path.resolve("artifacts");
mkdirSync(OUT_DIR, { recursive: true });

const htmlContent = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>口谕草稿 - 开放旨意估价与卡片</title>
  <style>
    :root {
      --color-paper: #fcfbf9;
      --color-gold: #c5a059;
      --color-ink-soft: #666666;
      --color-cinnabar: #c43c35;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background-color: var(--color-paper);
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      color: #1a1a1a;
      max-width: 100vw;
      overflow-x: hidden;
    }
    .panel-container {
      width: 100%;
      max-width: 100%;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      overflow-x: hidden;
    }
    header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 12px 16px;
      border-bottom: 1px solid rgba(197, 160, 89, 0.3);
    }
    h2 { font-size: 16px; font-weight: 500; letter-spacing: 0.1em; }
    .content {
      flex: 1;
      padding: 12px 16px;
      overflow-y: auto;
      overflow-x: hidden;
      max-width: 100%;
    }
    .draft-item {
      border: 1px solid rgba(197, 160, 89, 0.3);
      padding: 12px;
      margin-bottom: 12px;
      font-size: 14px;
      max-width: 100%;
      overflow-wrap: anywhere;
    }
    .card-header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: baseline;
      gap: 8px;
    }
    .tag {
      border: 1px solid rgba(197, 160, 89, 0.3);
      padding: 2px 6px;
      font-size: 10px;
      color: var(--color-ink-soft);
    }
    .tag-unverified {
      border-color: rgba(196, 60, 53, 0.4);
      color: var(--color-cinnabar);
    }
    .tag-status {
      font-size: 12px;
      color: var(--color-gold);
    }
    .oracle-text {
      margin-top: 4px;
      color: var(--color-ink-soft);
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .preview-box {
      margin-top: 8px;
      border: 1px solid rgba(197, 160, 89, 0.3);
      padding: 8px;
      font-size: 12px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .open-ops-title {
      font-size: 10px;
      color: var(--color-ink-soft);
    }
    .open-ops-list {
      list-style: none;
      font-size: 12px;
      color: var(--color-ink-soft);
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .estimate-box {
      margin-top: 8px;
      border: 1px solid rgba(197, 160, 89, 0.3);
      background: rgba(197, 160, 89, 0.05);
      padding: 8px;
      font-size: 12px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      overflow-wrap: anywhere;
      word-break: break-word;
    }
    .estimate-row {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      column-gap: 12px;
      row-gap: 4px;
    }
    .text-cinnabar { color: var(--color-cinnabar); }
    .text-ink-soft { color: var(--color-ink-soft); }
    .text-xs { font-size: 12px; }
    .text-10px { font-size: 10px; }
    .font-medium { font-weight: 500; }
    .btn {
      border: 1px solid rgba(197, 160, 89, 0.6);
      background: transparent;
      padding: 4px 12px;
      font-size: 12px;
      cursor: pointer;
    }
    .btn-approve {
      border-color: rgba(196, 60, 53, 0.6);
      background: rgba(196, 60, 53, 0.1);
      color: var(--color-cinnabar);
    }
    .form-label {
      display: block;
      font-size: 12px;
      margin-top: 8px;
    }
    /* 移动端 16px 避免 Safari 缩放 */
    .form-input, .form-textarea {
      display: block;
      width: 100%;
      border: 1px solid rgba(102, 102, 102, 0.3);
      background: var(--color-paper);
      padding: 4px 8px;
      font-size: 16px;
      margin-top: 4px;
      outline: none;
    }
    @media (min-width: 640px) {
      .form-input, .form-textarea {
        font-size: 12px;
      }
    }
  </style>
</head>
<body>
  <div class="panel-container">
    <header>
      <h2>口谕草稿</h2>
      <button class="btn">关闭</button>
    </header>
    <div class="content">
      <p class="text-xs text-ink-soft">只起草、不执行；修改即送审。未保存的修改按草稿分别保留。</p>

      <!-- 卡片 1: 开放旨意预览与估价展示 -->
      <div class="draft-item" id="draft-1">
        <div class="card-header">
          <p class="font-medium">修缮太庙谕</p>
          <div style="display: flex; gap: 8px; align-items: baseline;">
            <span class="tag">本场成谕</span>
            <span class="tag tag-unverified" data-testid="oral-unverified">未校验</span>
            <span class="tag-status">待御览</span>
          </div>
        </div>
        <p class="oracle-text">太庙年久失修，着工部从太仓支银三十万两速行修葺，以正国典。</p>

        <div class="preview-box" data-testid="oral-payload-preview">
          <p>开放旨意：修缮太庙；主办 工部尚书</p>
          <p>主办人：工部尚书</p>

          <div class="open-ops">
            <p class="open-ops-title">原语：</p>
            <ul class="open-ops-list">
              <li>多旬事项 · 太庙修缮（中）</li>
              <li>调某项 · 人心 升（小）</li>
              <li>长期政令 · 祭祀例（小）</li>
              <li>人事好恶 · 礼部侍郎 加恩（小）</li>
              <li>纯礼仪（小）</li>
              <li>支出 · 太仓（中）</li>
            </ul>
          </div>

          <div class="estimate-box" data-testid="oral-estimate-box">
            <div class="estimate-row">
              <span>预估 DC18</span>
              <span>代价 30</span>
              <span>收益 45</span>
              <span>折减 折 0.8（收益过大，按守恒折减）</span>
            </div>
            <p class="text-cinnabar">伤派系：清流、宗室</p>
            <p class="text-ink-soft">递减提示：同类六旬内已重复 2 次（收益递减）</p>
            <p class="text-cinnabar font-medium" data-testid="oral-estimate-extreme">
              此旨为国本大计，批准后先开廷议，不会立即动工
            </p>
            <p class="text-cinnabar font-medium" data-testid="oral-estimate-shiwai">
              此旨涉世外，程序不判准驳，批准后挂待内阁票拟、司礼监批红，呈皇上裁定
            </p>
            <p class="text-10px text-ink-soft">估价仅供参考，实际由引擎结算时的世界决定</p>
            <p class="text-10px text-ink-soft">估价依据存档版本 42</p>
          </div>

          <div style="display: flex; gap: 8px; margin-top: 4px;">
            <button class="btn btn-approve" data-testid="oral-approve">确认无误，批准</button>
          </div>
        </div>
      </div>

      <!-- 卡片 2: 无 proposal 有 rejectReason（隐藏预览按钮） -->
      <div class="draft-item" id="draft-2">
        <div class="card-header">
          <p class="font-medium">荒唐大计草稿</p>
          <div style="display: flex; gap: 8px; align-items: baseline;">
            <span class="tag">本场成谕</span>
            <span class="tag-status">待御览</span>
          </div>
        </div>
        <p class="oracle-text">天降祥瑞，免天下赋税三年。</p>
        <div style="margin-top: 8px;">
          <p class="text-xs text-cinnabar" data-testid="oral-payload-rejected">
            此决议暂不能由系统执行：所耗过巨，国库空虚无从施行。可自行在回合里下旨办理。
          </p>
        </div>
      </div>

      <!-- 卡片 3: 已批准并带 pendingNotice -->
      <div class="draft-item" id="draft-3">
        <div class="card-header">
          <p class="font-medium">廷议变法草稿</p>
          <div style="display: flex; gap: 8px; align-items: baseline;">
            <span class="tag">本条成谕</span>
            <span class="tag-status">已御览</span>
          </div>
        </div>
        <p class="oracle-text">厘正两税条规。</p>
        <div style="margin-top: 4px;">
          <p class="text-xs text-ink-soft" data-testid="oral-approved">
            已受理，待廷议：世界已写入，后续由圣裁决定
          </p>
        </div>
      </div>

      <!-- 编辑区输入框测试 -->
      <div class="draft-item" id="draft-edit">
        <p class="font-medium">编辑表单</p>
        <label class="form-label">
          标题（最多 80 字）
          <input class="form-input" id="test-title-input" value="修缮太庙谕" />
        </label>
        <label class="form-label">
          口谕原文（最多 1000 字）
          <textarea class="form-textarea" id="test-text-textarea" rows="3">太庙年久失修，着工部从太仓支银三十万两速行修葺。</textarea>
        </label>
      </div>

      <div id="measurements" style="display: none;"></div>
    </div>
  </div>

  <script>
    window.addEventListener("DOMContentLoaded", () => {
      const titleInput = document.getElementById("test-title-input");
      const textArea = document.getElementById("test-text-textarea");
      const titleFontSize = window.getComputedStyle(titleInput).fontSize;
      const textFontSize = window.getComputedStyle(textArea).fontSize;
      const scrollWidth = document.documentElement.scrollWidth;
      const innerWidth = window.innerWidth;
      const hasHorizontalOverflow = scrollWidth > innerWidth;
      
      const info = {
        innerWidth,
        scrollWidth,
        hasHorizontalOverflow,
        titleFontSize,
        textFontSize,
      };
      document.getElementById("measurements").textContent = JSON.stringify(info);
    });
  </script>
</body>
</html>`;

const HTML_PATH = path.join(OUT_DIR, "preview-harness.html");
writeFileSync(HTML_PATH, htmlContent, "utf8");

function measureViewport(width, height) {
  const out = execSync(
    `/usr/bin/chromium --headless=new --no-sandbox --disable-gpu --window-size=${width},${height} --virtual-time-budget=2000 --dump-dom "file://${HTML_PATH}"`,
    { encoding: "utf8" }
  );
  const match = out.match(/<div id="measurements"[^>]*>(\{.*?\})<\/div>/);
  if (!match) throw new Error(`Failed to find measurements in Chromium output for ${width}x${height}`);
  return JSON.parse(match[1]);
}

console.log("HTML harness written to:", HTML_PATH);

console.log("Measuring layout with Chromium in desktop (1280x800)...");
const desktopData = measureViewport(1280, 800);
console.log("Desktop 1280 layout result:", desktopData);
if (desktopData.hasHorizontalOverflow) {
  throw new Error("FAIL: Desktop has horizontal overflow!");
}

console.log("Measuring layout with Chromium in mobile (390x844)...");
const mobile390Data = measureViewport(390, 844);
console.log("Mobile 390 layout result:", mobile390Data);
if (mobile390Data.hasHorizontalOverflow) {
  throw new Error("FAIL: Mobile 390 has horizontal overflow!");
}
if (parseFloat(mobile390Data.titleFontSize) < 16) {
  throw new Error(`FAIL: Title input font size is ${mobile390Data.titleFontSize}, expected >= 16px`);
}
if (parseFloat(mobile390Data.textFontSize) < 16) {
  throw new Error(`FAIL: Textarea font size is ${mobile390Data.textFontSize}, expected >= 16px`);
}

console.log("Measuring layout with Chromium in mobile (375x812)...");
const mobile375Data = measureViewport(375, 812);
console.log("Mobile 375 layout result:", mobile375Data);
if (mobile375Data.hasHorizontalOverflow) {
  throw new Error("FAIL: Mobile 375 has horizontal overflow!");
}
if (parseFloat(mobile375Data.titleFontSize) < 16) {
  throw new Error(`FAIL: Title input font size is ${mobile375Data.titleFontSize}, expected >= 16px`);
}
if (parseFloat(mobile375Data.textFontSize) < 16) {
  throw new Error(`FAIL: Textarea font size is ${mobile375Data.textFontSize}, expected >= 16px`);
}

// 1. 桌面视口 1280x800 截图
const DESKTOP_PNG = path.join(OUT_DIR, "open-edict-desktop-1280.png");
console.log("Running Chromium desktop screenshot (1280x800)...");
execSync(
  `/usr/bin/chromium --headless=new --no-sandbox --disable-gpu --window-size=1280,800 --screenshot="${DESKTOP_PNG}" "file://${HTML_PATH}"`,
  { stdio: "inherit" }
);
const desktopStat = statSync(DESKTOP_PNG);
console.log(`Desktop screenshot captured: ${DESKTOP_PNG} (${desktopStat.size} bytes)`);

// 2. 手机视口 390x844 截图
const MOBILE_PNG = path.join(OUT_DIR, "open-edict-mobile-390.png");
console.log("Running Chromium mobile screenshot (390x844)...");
execSync(
  `/usr/bin/chromium --headless=new --no-sandbox --disable-gpu --window-size=390,844 --screenshot="${MOBILE_PNG}" "file://${HTML_PATH}"`,
  { stdio: "inherit" }
);
const mobileStat = statSync(MOBILE_PNG);
console.log(`Mobile screenshot captured: ${MOBILE_PNG} (${mobileStat.size} bytes)`);

// 3. 手机 375x812 截图
const MOBILE_375_PNG = path.join(OUT_DIR, "open-edict-mobile-375.png");
console.log("Running Chromium mobile 375 screenshot (375x812)...");
execSync(
  `/usr/bin/chromium --headless=new --no-sandbox --disable-gpu --window-size=375,812 --screenshot="${MOBILE_375_PNG}" "file://${HTML_PATH}"`,
  { stdio: "inherit" }
);
const mobile375Stat = statSync(MOBILE_375_PNG);
console.log(`Mobile 375 screenshot captured: ${MOBILE_375_PNG} (${mobile375Stat.size} bytes)`);

console.log("ALL CHROMIUM VIEWPORT AND LAYOUT VERIFICATIONS PASSED!");
