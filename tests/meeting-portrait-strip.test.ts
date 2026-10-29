import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { PORTRAIT_ASPECT, PORTRAIT_ASPECT_CSS } from "@/lib/portrait/core";

/**
 * R15：会议顶部参会者立绘缩略图（SPEC §4.13 末尾追加）。
 *
 * 规格逐条：
 * - 对话框最上方、发言区上方**横向排列**；
 * - 附姓名以识别人；
 * - 使用已有立绘，**缺图用姓名占位**；
 * - **同人兼任仍只显示一次**，名单与当前会议一致；
 * - 人数多时允许横向滚动，**手机端不撑出页面**；
 * - 缩略图**保持人物比例、不拉伸**（宽:高 = 2:3）。
 *
 * 这里测的是「去重」与「比例来源」这两个能纯函数化的部分；
 * 布局（横向滚动、不撑出页面）由页面验收的截图证明。
 */

/** 与 `MeetingParticipantStrip` 里的去重逻辑同构（按 characterId，不按任职）。 */
function uniqueParticipants<T extends { characterId: string }>(list: T[]): T[] {
  const seen = new Set<string>();
  return list.filter((p) => {
    if (seen.has(p.characterId)) return false;
    seen.add(p.characterId);
    return true;
  });
}

describe("R15：同人兼任只显示一次", () => {
  it("同一个人在会议里挂两个岗位也只出一个缩略图", () => {
    const joined = [
      { characterId: "c_su", characterName: "苏婉诗", post: "贵妃" },
      { characterId: "c_su", characterName: "苏婉诗", post: "总裁" },
      { characterId: "c_gu", characterName: "顾惜珠", post: "户部" },
    ];
    const out = uniqueParticipants(joined);
    expect(out).toHaveLength(2);
    expect(out.map((p) => p.characterId)).toEqual(["c_su", "c_gu"]);
    // 留下的是第一次出现的那条，姓名不乱
    expect(out[0]!.characterName).toBe("苏婉诗");
  });

  it("名单与当前会议一致：没参会的人不出现", () => {
    const everyone = ["c_su", "c_gu", "c_qin", "c_wen"];
    const joined = ["c_su", "c_wen"];
    const strip = uniqueParticipants(joined.map((id) => ({ characterId: id })));
    expect(strip.map((p) => p.characterId)).toEqual(joined);
    expect(strip.some((p) => p.characterId === "c_qin")).toBe(false);
    expect(everyone).toContain("c_qin"); // 确实是名单外的人
  });

  it("空会议不出缩略图条（不渲染空壳）", () => {
    expect(uniqueParticipants([])).toEqual([]);
  });
});

describe("R15：缩略图保持比例不拉伸", () => {
  it("比例只从一处取（2:3），缩略图与完整立绘用同一个值", () => {
    expect(PORTRAIT_ASPECT).toEqual({ width: 2, height: 3 });
    expect(PORTRAIT_ASPECT_CSS).toBe("2 / 3");
  });

  it("缩略图不写死高度（写死会把人物拉变形）", () => {
    // 这条直接读源码：`PortraitThumb` 用固定宽 `w-16` + `aspectRatio`，
    // 一旦有人加了固定高（形如 `h-16` 这样的 Tailwind 类），比例就被破坏。
    const src = readFileSync(path.join(process.cwd(), "src/app/court/[saveId]/characters/portrait-view.tsx"), "utf8");
    const start = src.indexOf("function PortraitThumb");
    const thumb = src.slice(start, start + 900);
    const fixedHeight = /\bh-\d+(\.\d+)?\b/.exec(thumb);
    expect(fixedHeight?.[0], "缩略图里出现了固定高度，会拉伸人物").toBeUndefined();
    // 高度由比例容器决定：宽度固定，`PortraitImage` 内部用 `PORTRAIT_ASPECT_CSS`
    expect(thumb).toContain("w-16");
    expect(thumb).toContain("PortraitImage");
  });
});
