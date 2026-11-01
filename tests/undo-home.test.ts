import { afterEach, describe, expect, it, vi } from "vitest";

import { latestUndoableAnnalsItem, requestUndo } from "@/app/court/[saveId]/undo-action";

/** 首页「收回成命」：最新未作废起居注 + 不经模型直接撤（SPEC §4.3、§7.2）。 */

describe("确认框显示最新一条未作废起居注", () => {
  it("取最后一条未作废的行；跳过被撤销作废的行", () => {
    const items = [
      { seq: 1, line: "R1 拨款" },
      { seq: 2, line: "R2 派单" },
      { seq: 3, line: "↩ 撤销 R2", voided: true },
      { seq: 4, line: "R3 修城" },
    ];
    expect(latestUndoableAnnalsItem(items)?.line).toBe("R3 修城");
  });

  it("全部作废或空列表时没有可显示的行", () => {
    expect(latestUndoableAnnalsItem([{ line: "x", voided: true }])).toBeNull();
    expect(latestUndoableAnnalsItem([])).toBeNull();
  });
});

describe("收回成命不需要模型路由", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("只调用既有 /undo 接口（不碰任何模型接口），成功返回 ok", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ ok: true, code: 0 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const result = await requestUndo("save-1", false);
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/saves/save-1/undo");
    expect(calls[0]!.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ force: false });
  });

  it("强制撤销把 force=true 传给同一个接口", async () => {
    let sent: RequestInit | undefined;
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      sent = init;
      return new Response(JSON.stringify({ ok: true, code: 0 }), { status: 200 });
    });
    const result = await requestUndo("save-1", true);
    expect(result.ok).toBe(true);
    expect(JSON.parse(String(sent?.body))).toEqual({ force: true });
  });

  it("引擎拒办（空旬「天时已过」）原样带回 code 与错误文案", async () => {
    vi.stubGlobal("fetch", async () => {
      return new Response(JSON.stringify({ ok: false, code: 3, error: "天时已过，空旬不可收回" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const result = await requestUndo("save-1", false);
    expect(result.ok).toBe(false);
    expect(result.code).toBe(3);
    expect(result.error).toContain("天时已过");
  });
});
