import { describe, expect, it } from "vitest";

import { decide } from "../scripts/check-preview-db.mjs";

/**
 * 预览库隔离的判定。
 *
 * 为什么要有这一步：`spec/运维现状.md` §4 说预览与生产共用同一个 Neon 库。
 * 共用的话，预览上的任何写入都会落进生产数据（建档、下旨、存玩家 API key），
 * 而且两边 `APP_SECRET` 不同、解不开对方存的 key。
 * 所以「预览写入与调度测试」之前必须先证明两边不是一个库。
 *
 * 判定必须 **fail closed**：拿不到证据 ≠ 通过。
 *
 * 判定逻辑只有一份（`scripts/check-preview-db.mjs`，零依赖、可直接 `node` 跑），
 * 这里测的就是它——不另写一份 TS 版，免得两处逻辑漂移。
 */

type DbProbe = {
  probed: boolean;
  reachable: boolean;
  fingerprint?: string | null;
  hasSysid?: boolean;
  /** 连接域名的哈希；不参与 fingerprint */
  endpoint?: string | null;
  users?: number;
  saves?: number;
  events?: number;
  reason?: string;
};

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
    expect(decide(ok("aaaaaaaaaaaa"), ok("bbbbbbbbbbbb")).verdict).toBe("isolated");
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

  it("取不到稳定身份时即使指纹不同也不能放行", () => {
    const v = decide(ok("a", { hasSysid: false }), ok("b", { hasSysid: true }));
    expect(v.verdict).toBe("unknown");
    expect(v.message).toContain("禁止预览写入");
  });

  it("未执行探测不能仅凭伪指纹放行", () => {
    expect(decide(ok("a", { probed: false }), ok("b")).verdict).toBe("unknown");
  });

  it("空指纹不会被当成「不同」（fail open 就是漏洞）", () => {
    // 写这条时抓到的真缺陷：原实现只判 `prod.fingerprint === preview.fingerprint`，
    // 空指纹不等于另一个指纹，于是被判成 isolated——把「没算出来」当成「已隔离」。
    expect(decide(ok("", { fingerprint: "" }), ok("b")).verdict).not.toBe("isolated");
    expect(decide(ok("a"), ok("", { fingerprint: "" })).verdict).not.toBe("isolated");
    expect(decide(ok("", { fingerprint: "" }), ok("", { fingerprint: "" })).verdict).not.toBe("isolated");
  });
});

describe("端点不是分支身份证明", () => {
  it("同指纹不同端点仍需控制面核对，不能直接放行", () => {
    // 一个分支可以有多个端点，pooled/direct 也有不同域名；哈希不同不是隔离证据。
    const prod = ok("samefingerprint", { endpoint: "ep-prod-111" });
    const preview = ok("samefingerprint", { endpoint: "ep-preview-222" });
    const v = decide(prod, preview);
    expect(v.verdict).toBe("unknown");
    expect(v.message).toContain("禁止预览写入");
  });

  it("同一端点的直连与池化域名不同，也不能判为隔离", () => {
    const v = decide(ok("same", { endpoint: "direct-host-hash" }), ok("same", { endpoint: "pooler-host-hash" }));
    expect(v.verdict).not.toBe("isolated");
  });

  it("同一分支的主计算与读副本端点不同，也不能判为隔离", () => {
    const v = decide(ok("same", { endpoint: "rw-host-hash" }), ok("same", { endpoint: "ro-host-hash" }));
    expect(v.verdict).not.toBe("isolated");
  });

  it("指纹相同、端点也相同 → 仍是 shared，不许写入", () => {
    const prod = ok("samefp", { endpoint: "ep-same" });
    const preview = ok("samefp", { endpoint: "ep-same" });
    const v = decide(prod, preview);
    expect(v.verdict).toBe("shared");
    expect(v.message).toContain("禁止在预览上做任何写入测试");
  });

  it("指纹相同、但端点数拿不到 → shared（不给没证据的放行）", () => {
    const v = decide(ok("samefp", { endpoint: null }), ok("samefp", { endpoint: "ep-x" }));
    expect(v.verdict).toBe("shared");
  });

  it("指纹不同 → isolated，与端点无关", () => {
    expect(decide(ok("a", { endpoint: "e1" }), ok("b", { endpoint: "e1" })).verdict).toBe("isolated");
  });
});

