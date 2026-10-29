import { describe, expect, it } from "vitest";

import { scopedIdempotencyKey } from "@/engine-client/run";

/**
 * F05：幂等键必须按「操作域 + 用户 + 存档 + 原始 key」隔离。
 *
 * 复现里两个存档用同一个 key，第二档直接回放第一档的「启用成功」，
 * 实际上第二档根本没有 org_ext。这组纯函数测试钉住键的作用域。
 */
describe("幂等键作用域", () => {
  const base = { domain: "apply" as const, userId: "u1", saveId: "s1", rawKey: "abc" };

  it("同用户/同存档/同域/同 key → 同一个键", () => {
    expect(scopedIdempotencyKey(base.domain, base.userId, base.saveId, base.rawKey))
      .toBe(scopedIdempotencyKey(base.domain, base.userId, base.saveId, base.rawKey));
  });

  it("跨存档不共享", () => {
    expect(scopedIdempotencyKey("apply", "u1", "s1", "abc"))
      .not.toBe(scopedIdempotencyKey("apply", "u1", "s2", "abc"));
  });

  it("跨用户不共享", () => {
    expect(scopedIdempotencyKey("apply", "u1", "s1", "abc"))
      .not.toBe(scopedIdempotencyKey("apply", "u2", "s1", "abc"));
  });

  it("跨操作域不共享", () => {
    expect(scopedIdempotencyKey("apply", "u1", "s1", "abc"))
      .not.toBe(scopedIdempotencyKey("dispatch", "u1", "s1", "abc"));
  });

  it("原始 key 不同则不同，且不把原始 key 明文放进主键", () => {
    const a = scopedIdempotencyKey("apply", "u1", "s1", "abc");
    const b = scopedIdempotencyKey("apply", "u1", "s1", "abd");
    expect(a).not.toBe(b);
    expect(a).not.toContain("abc");
  });
});
