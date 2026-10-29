import { describe, expect, it } from "vitest";

import {
  ASPECT_TOLERANCE,
  PORTRAIT_ASPECT,
  PORTRAIT_ASPECT_CSS,
  buildPortraitLibrary,
  isPortraitRatio,
  pickPortrait,
  placeholderText,
  portraitKey,
  type PortraitRow,
} from "@/lib/portrait/core";
import { readImageSize } from "@/lib/portrait/store";

/**
 * 立绘的纯逻辑（SPEC §3.9、R15）。
 *
 * 三组重点：
 * 1. **比例 2:3 只定义一处**，且挡住横图/方图；
 * 2. **多形象按服装×表情×状态组织**，同组合不重复；
 * 3. **缺图必须是占位，不能假称已换装**；手动选择优先于 AI。
 */

function row(over: Partial<PortraitRow> = {}): PortraitRow {
  return {
    id: `p-${Math.random().toString(36).slice(2, 8)}`,
    saveId: "s1",
    characterId: "c_su",
    characterKey: "c_su",
    outfit: "朝服",
    expression: "平静",
    state: "常态",
    path: "portraits/x.png",
    width: 1024,
    height: 1536,
    selected: false,
    source: "upload",
    createdAt: new Date(0).toISOString(),
    ...over,
  };
}

describe("比例：宽:高 = 2:3", () => {
  it("常量只有一处：2 × 3，CSS 是 2 / 3", () => {
    expect(PORTRAIT_ASPECT).toEqual({ width: 2, height: 3 });
    expect(PORTRAIT_ASPECT_CSS).toBe("2 / 3");
  });

  it("常见竖向尺寸都合规", () => {
    const sizes: [number, number][] = [[1024, 1536], [2048, 3072], [800, 1200], [1200, 1800], [960, 1440]];
    for (const [w, h] of sizes) {
      expect(isPortraitRatio({ width: w, height: h }), `${w}×${h}`).toBe(true);
    }
  });

  it("横图与方图一律拒绝", () => {
    const bad: [number, number][] = [[1536, 1024], [1024, 1024], [1920, 1080], [3000, 1000]];
    for (const [w, h] of bad) {
      expect(isPortraitRatio({ width: w, height: h }), `${w}×${h} 不该通过`).toBe(false);
    }
  });

  it("允许整数换算的零头（容差内）", () => {
    // 1024 宽对应的理论高是 1536；1537 差 0.065%，远小于 2%
    expect(isPortraitRatio({ width: 1024, height: 1537 })).toBe(true);
    // 差 5% 就该拒
    expect(isPortraitRatio({ width: 1024, height: 1613 })).toBe(false);
    expect(ASPECT_TOLERANCE).toBeGreaterThan(0.001);
  });

  it("零/负/NaN 不通过（不能因为算不出来就放行）", () => {
    expect(isPortraitRatio({ width: 0, height: 0 })).toBe(false);
    expect(isPortraitRatio({ width: -1024, height: -1536 })).toBe(false);
    expect(isPortraitRatio({ width: NaN, height: 1536 })).toBe(false);
  });
});

describe("比例边界（R17-7：迁移/应用/预检同一判据）", () => {
  it("2% 边界含等号：恰好 2% 的整数尺寸算合法", () => {
    // h=300、|3w−2h|=12=300/25，即相对偏差恰好 0.02
    expect(isPortraitRatio({ width: 204, height: 300 })).toBe(true);
    expect(isPortraitRatio({ width: 196, height: 300 })).toBe(true);
    // 换成放大 100 万倍的同一比例也一样（整数比较不丢精度）
    expect(isPortraitRatio({ width: 204_000_000, height: 300_000_000 })).toBe(true);
    expect(isPortraitRatio({ width: 196_000_000, height: 300_000_000 })).toBe(true);
  });

  it("越过 2% 边界一点点就不合法", () => {
    expect(isPortraitRatio({ width: 205, height: 300 })).toBe(false);
    expect(isPortraitRatio({ width: 195, height: 300 })).toBe(false);
    expect(isPortraitRatio({ width: 205_000_000, height: 300_000_000 })).toBe(false);
  });

  it("审阅复现的尺寸：600×910 合法、600×1000 不合法", () => {
    expect(isPortraitRatio({ width: 600, height: 910 })).toBe(true);
    expect(isPortraitRatio({ width: 600, height: 1000 })).toBe(false);
    // 1024×1537 只有 0.065% 偏差；1024×1613 差 5%
    expect(isPortraitRatio({ width: 1024, height: 1537 })).toBe(true);
    expect(isPortraitRatio({ width: 1024, height: 1613 })).toBe(false);
  });

  it("容差常量与整数判据同源（改常量必须同时改 SQL 函数与测试）", () => {
    expect(ASPECT_TOLERANCE).toBe(0.02);
    // 0.02 = 1/50，整数判据 25·|3w−2h| ≤ h 由它推导
    expect(1 / ASPECT_TOLERANCE).toBe(50);
    // BigInt 路径用的 scale = 1/(2·0.02) 必须恰好是整数 25（浮点不等就退回浮点判据）
    expect(1 / (2 * ASPECT_TOLERANCE)).toBe(25);
    expect(PORTRAIT_ASPECT).toEqual({ width: 2, height: 3 });
  });

  it("无穷大/非整数也按相对公式判，不因算不出来放行", () => {
    expect(isPortraitRatio({ width: Infinity, height: 1536 })).toBe(false);
    expect(isPortraitRatio({ width: 1024, height: Infinity })).toBe(false);
    expect(isPortraitRatio({ width: 1024.5, height: 1536.75 })).toBe(true);
  });
});

describe("读图片头拿宽高（不解码像素）", () => {
  /** 造一个最小 PNG 头：8 字节签名 + IHDR 长度/类型 + 宽高各 4 字节。 */
  function pngHeader(width: number, height: number): Buffer {
    const b = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
    b.writeUInt32BE(13, 8); // IHDR 长度
    b.write("IHDR", 12, "ascii");
    b.writeUInt32BE(width, 16);
    b.writeUInt32BE(height, 20);
    return b;
  }

  it("PNG", () => {
    const { size, mime } = readImageSize(pngHeader(1024, 1536));
    expect(size).toEqual({ width: 1024, height: 1536 });
    expect(mime).toBe("image/png");
  });

  it("JPEG：扫到 SOF0 才取宽高", () => {
    // FF D8 | FF E0(APP0, len 16) 占位 | FF C0(SOF0, len 17) 高宽
    const app0 = Buffer.alloc(18);
    app0[0] = 0xff; app0[1] = 0xe0; app0.writeUInt16BE(16, 2);
    const sof = Buffer.alloc(19);
    sof[0] = 0xff; sof[1] = 0xc0; sof.writeUInt16BE(17, 2);
    sof[3] = 8; // 精度
    sof.writeUInt16BE(1536, 5); // 高
    sof.writeUInt16BE(1024, 7); // 宽
    const buf = Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof]);
    const { size, mime } = readImageSize(buf);
    expect(size).toEqual({ width: 1024, height: 1536 });
    expect(mime).toBe("image/jpeg");
  });

  it("WebP · VP8X 扩展格式", () => {
    const b = Buffer.alloc(30);
    b.write("RIFF", 0, "ascii");
    b.writeUInt32LE(22, 4);
    b.write("WEBP", 8, "ascii");
    b.write("VP8X", 12, "ascii");
    // 24 位宽高，各减 1
    const w = 1023, h = 1535;
    b[24] = w & 0xff; b[25] = (w >> 8) & 0xff; b[26] = (w >> 16) & 0xff;
    b[27] = h & 0xff; b[28] = (h >> 8) & 0xff; b[29] = (h >> 16) & 0xff;
    const { size, mime } = readImageSize(b);
    expect(size).toEqual({ width: 1024, height: 1536 });
    expect(mime).toBe("image/webp");
  });

  it("不认识的格式明确报错，不猜尺寸", () => {
    expect(() => readImageSize(Buffer.from("GIF89a............"))).toThrow(/只支持 PNG/);
  });
});

describe("形象库：多套形象与当前选择", () => {
  it("同一角色多套形象都能列出来（服装×表情×状态）", () => {
    const rows = [
      row({ id: "a", outfit: "朝服", expression: "平静", state: "常态", selected: true }),
      row({ id: "b", outfit: "常服", expression: "含笑", state: "常态" }),
      row({ id: "c", outfit: "甲胄", expression: "愠怒", state: "负伤" }),
    ];
    const lib = buildPortraitLibrary("c_su", rows);
    expect(lib.all).toHaveLength(3);
    expect(lib.current?.id).toBe("a");
    expect(new Set(lib.all.map(portraitKey)).size).toBe(3);
  });

  it("组合键把三项拼起来（同组合应被唯一约束挡住）", () => {
    expect(portraitKey({ outfit: "朝服", expression: "平静", state: "常态" })).toBe("朝服|平静|常态");
    expect(portraitKey({ outfit: "朝服", expression: "平静", state: "负伤" }))
      .not.toBe(portraitKey({ outfit: "朝服", expression: "平静", state: "常态" }));
  });

  it("没有图 → current 为 null，并说明原因（不返回「最接近的那张」）", () => {
    const lib = buildPortraitLibrary("c_nobody", []);
    expect(lib.current).toBeNull();
    expect(lib.all).toEqual([]);
    expect(lib.missingReason).toContain("姓名占位");
  });

  it("有图但没选中 → 仍然 null，不替玩家决定", () => {
    const lib = buildPortraitLibrary("c_su", [row({ id: "a", selected: false })]);
    expect(lib.current).toBeNull();
    expect(lib.missingReason).toContain("还没有选中");
  });

  it("尺寸不合规的图不参与选择（宁缺不拉变形）", () => {
    const lib = buildPortraitLibrary("c_su", [
      row({ id: "bad", width: 1536, height: 1024, selected: true }),
    ]);
    expect(lib.current).toBeNull();
    expect(lib.all).toEqual([]);
    expect(lib.missingReason).toContain("2:3");
  });

  it("合规与不合规混在一起：只用合规的，坏图仍留在记录里但不显示", () => {
    const lib = buildPortraitLibrary("c_su", [
      row({ id: "good", selected: true }),
      row({ id: "bad", width: 1000, height: 1000 }),
    ]);
    expect(lib.current?.id).toBe("good");
    expect(lib.all.map((r) => r.id)).toEqual(["good"]);
  });

  it("别的角色的图不算进来", () => {
    const lib = buildPortraitLibrary("c_su", [
      row({ id: "mine", characterKey: "c_su", selected: true }),
      row({ id: "other", characterKey: "c_gu", selected: true }),
    ]);
    expect(lib.all.map((r) => r.id)).toEqual(["mine"]);
    expect(lib.current?.id).toBe("mine");
  });
});

describe("手动选择优先于 AI（§3.9）", () => {
  it("手动 + AI 同时存在时，手动的赢", () => {
    const rows = [
      row({ id: "ai", source: "ai", selected: true, outfit: "常服" }),
      row({ id: "manual", source: "manual", selected: true, outfit: "朝服" }),
    ];
    expect(pickPortrait(rows)?.id).toBe("manual");
  });

  it("只有 AI 选中时用 AI 的（没有手动偏好就不该空着）", () => {
    const rows = [row({ id: "ai", source: "ai", selected: true })];
    expect(pickPortrait(rows)?.id).toBe("ai");
  });

  it("手动优先也要求尺寸合规（坏图不能被「手动」二字放行）", () => {
    const rows = [
      row({ id: "manual-bad", source: "manual", selected: true, width: 1600, height: 900 }),
      row({ id: "ai-good", source: "ai", selected: true }),
    ];
    expect(pickPortrait(rows)?.id).toBe("ai-good");
  });
});

describe("缺图占位", () => {
  it("用姓名首字，不编造图片", () => {
    expect(placeholderText("苏婉诗")).toBe("苏");
    expect(placeholderText("  顾惜珠 ")).toBe("顾");
    expect(placeholderText("")).toBe("？");
    expect(placeholderText("   ")).toBe("？");
  });
});
