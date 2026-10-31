import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { StageTextBody } from "@/app/court/[saveId]/characters/stage-text";

/**
 * 会议/单聊共用的分段正文组件（SPEC §4.9）：
 * 台词正常字、动作浅色小字、心理活动浅色斜体 + 小「心」字；
 * 关掉「显示心声」后只隐藏心理活动，台词与动作仍在。
 */

const BODY = "臣以为当先核账。（拱手）〔户部这账恐怕不好看〕请皇上定夺。";

function render(showInnerVoice: boolean): string {
  return renderToStaticMarkup(createElement(StageTextBody, { body: BODY, showInnerVoice }));
}

describe("StageTextBody 分段渲染", () => {
  it("三种分段都渲染：台词、动作（含全角括号）、心理活动（含「心」印记）", () => {
    const html = render(true);
    expect(html).toContain("臣以为当先核账。");
    expect(html).toContain("（拱手）");
    expect(html).toContain("〔户部这账恐怕不好看〕");
    expect(html).toContain('data-stage="action"');
    expect(html).toContain('data-stage="inner"');
    expect(html).toContain("心");
    // 顺序仍是原文顺序
    expect(html.indexOf("臣以为当先核账。")).toBeLessThan(html.indexOf("（拱手）"));
    expect(html.indexOf("（拱手）")).toBeLessThan(html.indexOf("〔户部这账恐怕不好看〕"));
    expect(html.indexOf("〔户部这账恐怕不好看〕")).toBeLessThan(html.indexOf("请皇上定夺。"));
  });

  it("关闭显示心声：心理活动消失，台词与动作仍在", () => {
    const html = render(false);
    expect(html).toContain("臣以为当先核账。");
    expect(html).toContain("（拱手）");
    expect(html).toContain("请皇上定夺。");
    expect(html).not.toContain("〔户部这账恐怕不好看〕");
    expect(html).not.toContain("data-stage=\"inner\"");
    expect(html).not.toContain("心");
  });
});
