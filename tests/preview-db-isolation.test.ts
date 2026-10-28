import { describe, expect, it } from "vitest";

import { decide, type DbProbe } from "../scripts/check-preview-db";

/**
 * 预览库隔离的判定。
 *
 * 这件事的前提是**先证再写**：`spec/运维现状.md` §4 说预览与生产共用同一个 Neon 库，
 * 共用的话预览上的任何写入都会落进生产数据（建档、下旨、存玩家 API key），
 * 而且两边 `APP_SECRET` 不同、解不开对方存的 key。
 *
 * 所以判定必须 fail closed：拿不到证据 ≠ 通过。
 */

const ok = (fp: string, extra: Partial<DbProbe> = {}): DbProbe => ({
  probed: true,
  reachable: true,
  fingerprint: fp,
  hasSysid: true,
  users: 1,
  saves: 3,
  events: 9,
  ...extra,
});

describe("decide", () => {
  it("指纹不同 → 已隔离，可以测", () => {
    const v = decide(ok("aaaaaaaaaaaa"), ok("bbbbbbbbbbbb"));
    expect(v.verdict).toBe("isolated");
  });

  it("指纹相同 → 共用一个库，禁止写入测试", () => {
    const v = decide(ok("same12345678"), ok("same12345678"));
    expect(v.verdict).toBe("shared");
    expect(v.message).toContain("禁止在预览上做任何写入测试");
  });

  it("任一侧没有 dbProbe → 判不了（不是通过）", () => {
    expect(decide(ok("a"), null).verdict).toBe("unknown");
    expect(decide(null, ok("b")).verdict).toBe("unknown");
    expect(decide(null, null).verdict).toBe("unknown");
  });

  it("探针连不上库 → 判不了", () => {
    const down: DbProbe = { probed: true, reachable: false, reason: "库探活超时" };
    const v = decide(ok("a"), down);
    expect(v.verdict).toBe("unknown");
    expect(v.message).toContain("库探活超时");
  });

  it("取不到 system_identifier 时仍给结论，但提示判据弱一档", () => {
    const v = decide(ok("a", { hasSysid: false }), ok("b", { hasSysid: true }));
    expect(v.verdict).toBe("isolated");
    expect(v.message).toContain("弱一档");
  });

  it("指纹缺失（探针返回了但没给指纹）不会被当成「不同」", () => {
    const v = decide(ok("", { fingerprint: "" }), ok("b"));
    // 空指纹不等于「不同」——不该判 isolated
    expect(v.verdict).not.toBe("isolated");
  });
});
