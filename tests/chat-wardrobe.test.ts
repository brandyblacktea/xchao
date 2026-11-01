import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ChatWardrobe } from "@/app/court/[saveId]/characters/chat-wardrobe";
import { chatEscapeTarget } from "@/lib/ui/chat-overlay-escape";
import type { PortraitRow } from "@/lib/portrait/core";

/** 换装面板与对话窗 Esc 顺序（SPEC §4.9 第 9 条，2026-10-31 产品方追加）。 */

const portraits: PortraitRow[] = [
  {
    id: "p1", saveId: "s1", characterId: "c1", characterKey: "c1",
    outfit: "朝服", expression: "平静", state: "常态", path: "a.png",
    width: 400, height: 600, selected: true, source: "manual",
    createdAt: "2026-10-31T00:00:00.000Z",
  },
  {
    id: "p2", saveId: "s1", characterId: "c1", characterKey: "c1",
    outfit: "常服", expression: "含笑", state: "常态", path: "b.png",
    width: 400, height: 600, selected: false, source: "ai",
    createdAt: "2026-10-31T00:00:00.000Z",
  },
];

function render(all: PortraitRow[], currentId: string | null): string {
  return renderToStaticMarkup(createElement(ChatWardrobe, {
    saveId: "s1",
    characterKey: "c1",
    name: "秦惊鸿",
    all,
    currentId,
    onChanged: () => {},
    onClose: () => {},
  }));
}

describe("对话窗换装面板", () => {
  it("列出形象、标出服装·表情·状态与当前形象，并提供上传表单", () => {
    const html = render(portraits, "p1");
    expect(html).toContain("换装 · 秦惊鸿");
    expect(html).toContain("朝服·平静·常态（当前）");
    expect(html).toContain("常服·含笑·常态");
    expect(html).toContain("上传新形象");
    expect(html).toContain("上传立绘");
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
  });

  it("无形象时提示「尚无形象，可上传」", () => {
    const html = render([], null);
    expect(html).toContain("尚无形象，可上传");
  });
});

describe("对话窗内 Esc 关闭顺序", () => {
  it("放大层 → 换装面板 → 对话窗", () => {
    expect(chatEscapeTarget(true, true)).toBe("zoom");
    expect(chatEscapeTarget(true, false)).toBe("zoom");
    expect(chatEscapeTarget(false, true)).toBe("wardrobe");
    expect(chatEscapeTarget(false, false)).toBe("dialog");
  });
});
