// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, fireEvent, render, waitFor, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CatchUpBanner } from "@/app/court/[saveId]/catch-up-banner";
import { AdvanceModePanel } from "@/app/court/[saveId]/advance-mode-panel";
import {
  CATCH_UP_STALL_ERROR_MSG,
  CATCH_UP_WARNING_SKIP,
  CATCH_UP_WARNING_UNDO,
  ADVANCE_MODE_VERSION_CONFLICT_MSG,
  ADVANCE_MODE_SLOTS_CADENCE_MSG,
  SLOTS_CADENCE_SELECT_PRESET_HINT,
  type AdvanceModeView,
  type CatchUpPlanData,
} from "@/lib/advance/ui";
import { idempotencyKey } from "@/lib/api";

const SAVE_ID = "00000000-0000-4000-8000-000000000001";
const refreshMock = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    refresh: refreshMock,
    push: vi.fn(),
    replace: vi.fn(),
  }),
}));

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function defaultAdvanceModeView(overrides: Partial<AdvanceModeView> = {}): AdvanceModeView {
  return {
    mode: "lazy",
    autoOn: true,
    cadence: "day",
    xunPerTick: 1,
    everyDays: 1,
    lastSlotDate: "2026-11-04",
    canCatchUp: true,
    version: 10,
    ...overrides,
  };
}

function defaultCatchUpPlan(overrides: Partial<CatchUpPlanData> = {}): CatchUpPlanData {
  return {
    pendingSlots: 3,
    pendingXun: 3,
    capped: false,
    abandonedSlots: 0,
    fromDate: "2026-11-05",
    toDate: "2026-11-07",
    skipEdictMayReduce: true,
    undoBlockedAfter: true,
    ...overrides,
  };
}

beforeEach(() => {
  refreshMock.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("天时补算横幅组件（CatchUpBanner）", () => {
  it("canCatchUp 为 false 时不请求 catch-up 计划且不渲染横幅", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/advance-mode")) {
        return json({
          ok: true,
          data: defaultAdvanceModeView({ mode: "off", autoOn: false, canCatchUp: false }),
        });
      }
      return json({ ok: true, data: defaultCatchUpPlan() });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(CatchUpBanner, { saveId: SAVE_ID }));

    await waitFor(() => {
      expect(fetchMock.mock.calls.some((c) => String(c[0]).includes("/advance-mode"))).toBe(true);
    });

    // 等待潜在异步微任务
    await new Promise((r) => setTimeout(r, 60));

    // 严格断言：fetch 绝不得被以 /catch-up 调用
    const catchUpCalls = fetchMock.mock.calls.filter((c) => String(c[0]).includes("/catch-up"));
    expect(catchUpCalls).toHaveLength(0);
    expect(screen.queryByTestId("catch-up-banner")).toBeNull();
  });

  it("canCatchUp 为 true 但 pendingSlots 为 0 时不显示横幅（绝不挂空横幅）", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/advance-mode")) {
        return json({ ok: true, data: defaultAdvanceModeView() });
      }
      if (url.includes("/catch-up")) {
        return json({ ok: true, data: defaultCatchUpPlan({ pendingSlots: 0, pendingXun: 0 }) });
      }
      return json({ ok: false }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(CatchUpBanner, { saveId: SAVE_ID }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    expect(screen.queryByTestId("catch-up-banner")).toBeNull();
  });

  it("pendingSlots > 0 时醒目展示横幅并包含天数、旬数、日期范围与两大注意事项", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/advance-mode")) {
        return json({ ok: true, data: defaultAdvanceModeView() });
      }
      if (url.includes("/catch-up")) {
        return json({ ok: true, data: defaultCatchUpPlan() });
      }
      return json({ ok: false }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(CatchUpBanner, { saveId: SAVE_ID }));

    await waitFor(() => {
      expect(screen.getByTestId("catch-up-banner")).not.toBeNull();
    });

    const bannerText = screen.getByTestId("catch-up-banner-text").textContent;
    expect(bannerText).toContain("距上次已过 3 天，可补算 3 旬（从 2026-11-05 到 2026-11-07）");

    const warnings = screen.getByTestId("catch-up-warnings").textContent;
    expect(warnings).toContain(CATCH_UP_WARNING_UNDO);
    expect(warnings).toContain(CATCH_UP_WARNING_SKIP);
  });

  it("capped 为 true 时显示截断提示与略去天数", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/advance-mode")) {
        return json({ ok: true, data: defaultAdvanceModeView() });
      }
      if (url.includes("/catch-up")) {
        return json({
          ok: true,
          data: defaultCatchUpPlan({
            pendingSlots: 90,
            pendingXun: 90,
            capped: true,
            abandonedSlots: 15,
          }),
        });
      }
      return json({ ok: false }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(CatchUpBanner, { saveId: SAVE_ID }));

    await waitFor(() => {
      expect(screen.getByTestId("catch-up-capped-notice")).not.toBeNull();
    });

    const cappedNotice = screen.getByTestId("catch-up-capped-notice").textContent;
    expect(cappedNotice).toContain("超过 90 旬的部分已放弃，只补最近的 90 旬（已略去 15 天）");
  });

  it("【变异验证 1：不能静默自动补算】未点击确认补算前绝不发起 POST 请求", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/advance-mode")) {
        return json({ ok: true, data: defaultAdvanceModeView() });
      }
      if (url.includes("/catch-up")) {
        return json({ ok: true, data: defaultCatchUpPlan() });
      }
      return json({ ok: false }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(CatchUpBanner, { saveId: SAVE_ID }));

    await waitFor(() => {
      expect(screen.getByTestId("catch-up-confirm")).not.toBeNull();
    });

    // 此时只应发起 2 次 GET，绝无 POST
    const postCalls = fetchMock.mock.calls.filter((c) => {
      const init = c[1] as RequestInit | undefined;
      return init?.method === "POST";
    });
    expect(postCalls).toHaveLength(0);
  });

  it("【变异验证 2：多步循环推进】POST 返回 done: false 时自动继续下一批直到 done: true", async () => {
    let postCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/advance-mode")) {
        return json({ ok: true, data: defaultAdvanceModeView() });
      }
      if (url.includes("/catch-up") && (!init || init.method !== "POST")) {
        return json({ ok: true, data: defaultCatchUpPlan({ pendingSlots: 10, pendingXun: 10 }) });
      }
      if (url.includes("/catch-up") && init?.method === "POST") {
        postCount++;
        if (postCount === 1) {
          // 第一批：推了 6 旬，剩余 4 旬，尚未完成
          return json({
            ok: true,
            data: {
              done: false,
              advancedSlots: 6,
              advancedXun: 6,
              remainingSlots: 4,
              remainingXun: 4,
              currentDate: "2026-11-10",
              turn: 16,
            },
          });
        }
        // 第二批：推完剩余 4 旬，全部完成
        return json({
          ok: true,
          data: {
            done: true,
            advancedSlots: 4,
            advancedXun: 4,
            remainingSlots: 0,
            remainingXun: 0,
            currentDate: "2026-11-14",
            turn: 20,
          },
        });
      }
      return json({ ok: false }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(CatchUpBanner, { saveId: SAVE_ID }));

    await waitFor(() => {
      expect(screen.getByTestId("catch-up-confirm")).not.toBeNull();
    });

    // 点击确认补算
    fireEvent.click(screen.getByTestId("catch-up-confirm"));

    // 等待两次 POST 均执行完毕并展示成功提示
    await waitFor(() => {
      expect(postCount).toBe(2);
      expect(screen.getByTestId("catch-up-success")).not.toBeNull();
    });

    expect(screen.getByTestId("catch-up-success").textContent).toContain("已补算 10 旬");
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  it("【变异验证 3：中途出错保留进度并允许重试】中途失败保留进度并提供继续补算入口", async () => {
    let postCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/advance-mode")) {
        return json({ ok: true, data: defaultAdvanceModeView() });
      }
      if (url.includes("/catch-up") && (!init || init.method !== "POST")) {
        return json({ ok: true, data: defaultCatchUpPlan({ pendingSlots: 10, pendingXun: 10 }) });
      }
      if (url.includes("/catch-up") && init?.method === "POST") {
        postCount++;
        if (postCount === 1) {
          // 第一批成功 5 旬
          return json({
            ok: true,
            data: {
              done: false,
              advancedSlots: 5,
              advancedXun: 5,
              remainingSlots: 5,
              remainingXun: 5,
              currentDate: "2026-11-10",
              turn: 15,
            },
          });
        }
        if (postCount === 2) {
          // 第二批出错
          return json({ ok: false, error: "数据库连接中断" }, 500);
        }
        // 第三批（重试）成功推完
        return json({
          ok: true,
          data: {
            done: true,
            advancedSlots: 5,
            advancedXun: 5,
            remainingSlots: 0,
            remainingXun: 0,
            currentDate: "2026-11-15",
            turn: 20,
          },
        });
      }
      return json({ ok: false }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(CatchUpBanner, { saveId: SAVE_ID }));

    await waitFor(() => {
      expect(screen.getByTestId("catch-up-confirm")).not.toBeNull();
    });

    fireEvent.click(screen.getByTestId("catch-up-confirm"));

    // 第二次调用失败，界面显示错误，并保留第一批进度
    await waitFor(() => {
      expect(screen.getByTestId("catch-up-error")).not.toBeNull();
    });

    expect(screen.getByTestId("catch-up-error").textContent).toContain("数据库连接中断");
    expect(screen.getByTestId("catch-up-progress").textContent).toContain("已补算 5 旬，还剩 5 旬");
    expect(screen.getByTestId("catch-up-confirm").textContent).toBe("继续补算");

    // 点击重试，完成剩余补算
    fireEvent.click(screen.getByTestId("catch-up-confirm"));

    await waitFor(() => {
      expect(screen.getByTestId("catch-up-success")).not.toBeNull();
    });

    expect(screen.getByTestId("catch-up-success").textContent).toContain("已补算 10 旬");
  });

  it("补算进行中确认按钮禁用且重复点击绝不多发 POST 请求", async () => {
    let resolvePost: ((val: Response) => void) | null = null;
    let postCallCount = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/advance-mode")) {
        return json({ ok: true, data: defaultAdvanceModeView() });
      }
      if (url.includes("/catch-up") && (!init || init.method !== "POST")) {
        return json({ ok: true, data: defaultCatchUpPlan() });
      }
      if (url.includes("/catch-up") && init?.method === "POST") {
        postCallCount++;
        return new Promise<Response>((resolve) => {
          resolvePost = resolve;
        });
      }
      return json({ ok: false }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(CatchUpBanner, { saveId: SAVE_ID }));

    await waitFor(() => {
      expect(screen.getByTestId("catch-up-confirm")).not.toBeNull();
    });

    const confirmBtn = screen.getByTestId("catch-up-confirm") as HTMLButtonElement;
    // 首次点击触发 POST
    fireEvent.click(confirmBtn);

    // 确认按钮已禁用且文案变为“补算中…”
    expect(confirmBtn.disabled).toBe(true);
    expect(confirmBtn.textContent).toContain("补算中…");
    expect(postCallCount).toBe(1);

    // 进行中重复点击多次
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);

    // 断言在请求挂起期间，绝不会发起第二次 POST
    expect(postCallCount).toBe(1);

    // 恢复挂起的 POST 请求回包
    resolvePost!(
      json({
        ok: true,
        data: {
          done: true,
          advancedSlots: 3,
          advancedXun: 3,
          remainingSlots: 0,
          remainingXun: 0,
          currentDate: "2026-11-07",
          turn: 12,
        },
      }),
    );

    await waitFor(() => {
      expect(screen.getByTestId("catch-up-success")).not.toBeNull();
    });

    expect(postCallCount).toBe(1);
  });

  it("服务端连续无进展时停止循环并提示错误（最多 2 次 POST）", async () => {
    let postCallCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/advance-mode")) {
        return json({ ok: true, data: defaultAdvanceModeView() });
      }
      if (url.includes("/catch-up") && (!init || init.method !== "POST")) {
        return json({ ok: true, data: defaultCatchUpPlan({ pendingSlots: 5, pendingXun: 5 }) });
      }
      if (url.includes("/catch-up") && init?.method === "POST") {
        postCallCount++;
        // 始终返回无进展（done: false, advancedXun: 0, remainingXun: 5）
        return json({
          ok: true,
          data: {
            done: false,
            advancedSlots: 0,
            advancedXun: 0,
            remainingSlots: 5,
            remainingXun: 5,
            currentDate: "2026-11-05",
            turn: 10,
          },
        });
      }
      return json({ ok: false }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(CatchUpBanner, { saveId: SAVE_ID }));

    await waitFor(() => {
      expect(screen.getByTestId("catch-up-confirm")).not.toBeNull();
    });

    fireEvent.click(screen.getByTestId("catch-up-confirm"));

    await waitFor(() => {
      expect(screen.getByTestId("catch-up-error")).not.toBeNull();
    });

    // 连续两次响应 remainingXun 未减少即停止
    expect(postCallCount).toBe(2);
    expect(screen.getByTestId("catch-up-error").textContent).toBe(CATCH_UP_STALL_ERROR_MSG);
    expect(screen.getByTestId("catch-up-error").textContent).toBe("补算未能继续推进，请稍后重试");
    expect(screen.getByTestId("catch-up-confirm").textContent).toBe("继续补算");
  });

  it("点击稍后可隐藏横幅", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/advance-mode")) {
        return json({ ok: true, data: defaultAdvanceModeView() });
      }
      if (url.includes("/catch-up")) {
        return json({ ok: true, data: defaultCatchUpPlan() });
      }
      return json({ ok: false }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(CatchUpBanner, { saveId: SAVE_ID }));

    await waitFor(() => {
      expect(screen.getByTestId("catch-up-dismiss")).not.toBeNull();
    });

    fireEvent.click(screen.getByTestId("catch-up-dismiss"));

    expect(screen.queryByTestId("catch-up-banner")).toBeNull();
  });
});

describe("推进方式设置面板组件（AdvanceModePanel）", () => {
  it("正确读取并展示当前推进方式与速度", async () => {
    const fetchMock = vi.fn(async () => {
      return json({
        ok: true,
        data: defaultAdvanceModeView({
          mode: "off",
          cadence: "day",
          xunPerTick: 1,
          everyDays: 1,
        }),
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(AdvanceModePanel, { saveId: SAVE_ID }));

    await waitFor(() => {
      expect(screen.getByTestId("advance-mode-current")).not.toBeNull();
    });

    expect(screen.getByTestId("advance-mode-current").textContent).toContain("当前：关闭 · 每天 1 旬");
  });

  it("包含三档单选及关键提示说明", async () => {
    const fetchMock = vi.fn(async () => {
      return json({ ok: true, data: defaultAdvanceModeView({ mode: "off" }) });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(AdvanceModePanel, { saveId: SAVE_ID }));

    await waitFor(() => {
      expect(screen.getByTestId("advance-mode-panel")).not.toBeNull();
    });

    const panelText = screen.getByTestId("advance-mode-panel").textContent;
    expect(panelText).toContain("目前尚未启用，选了也不会在后台推进");
    expect(panelText).toContain("不产生后台计算");
  });

  it("切换为打开游戏时补算并选择每天 3 旬，发送带 Idempotency-Key 的 PUT 请求", async () => {
    let capturedPutBody: any = null;
    let capturedIdempotencyKey: string | null = null;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/advance-mode") && init?.method === "PUT") {
        capturedPutBody = JSON.parse(String(init.body));
        capturedIdempotencyKey = (init.headers as any)["idempotency-key"] ?? null;
        return json({
          ok: true,
          data: defaultAdvanceModeView({
            mode: "lazy",
            xunPerTick: 3,
            version: 11,
          }),
        });
      }
      return json({ ok: true, data: defaultAdvanceModeView({ mode: "off", version: 10 }) });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(AdvanceModePanel, { saveId: SAVE_ID }));

    await waitFor(() => {
      expect(screen.getByTestId("advance-mode-radio-lazy")).not.toBeNull();
    });

    // 选中 lazy 单选框
    fireEvent.click(screen.getByTestId("advance-mode-radio-lazy"));

    // 点击“每天 3 旬”预设
    const presetBtn = screen.getByTestId("advance-preset-radio-每天 3 旬");
    fireEvent.click(presetBtn);

    // 提交保存
    fireEvent.click(screen.getByTestId("advance-mode-submit"));

    await waitFor(() => {
      expect(screen.getByTestId("advance-mode-notice")).not.toBeNull();
    });

    expect(screen.getByTestId("advance-mode-notice").textContent).toContain("设置已保存");
    expect(capturedIdempotencyKey).toMatch(/^am-/);
    const req = new Request(`http://localhost/api/saves/${SAVE_ID}/advance-mode`, {
      method: "PUT",
      headers: { "idempotency-key": capturedIdempotencyKey! },
    });
    const validatedKey = idempotencyKey(req);
    expect(validatedKey).not.toBeNull();
    expect(validatedKey).toBe(capturedIdempotencyKey);
    expect(validatedKey!.length).toBeLessThanOrEqual(64);

    expect(capturedPutBody).toEqual({
      mode: "lazy",
      preset: "每天 3 旬",
      expectedVersion: 10,
    });
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  it("【幂等键机制】36 位 saveId 下 Idempotency-Key 经 @/lib/api 校验通过，网络失败重试复用同一键，表单变化换新键", async () => {
    const UUID_36 = "12345678-abcd-4ef0-9012-123456789abc";
    expect(UUID_36).toHaveLength(36);

    const capturedKeys: string[] = [];
    let simulateNetworkFail = true;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/advance-mode") && init?.method === "PUT") {
        const key = String((init?.headers as Record<string, string> | undefined)?.["idempotency-key"] ?? "");
        capturedKeys.push(key);

        // 用服务端真实 idempotencyKey() 校验该请求
        const req = new Request(`http://localhost${url}`, { method: "PUT", headers: init?.headers });
        const parsedKey = idempotencyKey(req);
        // 若超过 64 字符或为空，服务端 idempotencyKey(req) 必然返回 null
        expect(parsedKey).not.toBeNull();
        expect(parsedKey).toBe(key);
        expect(parsedKey!.length).toBeLessThanOrEqual(64);

        if (simulateNetworkFail) {
          throw new TypeError("Failed to fetch");
        }

        return json({
          ok: true,
          data: defaultAdvanceModeView({ mode: "lazy", xunPerTick: 1, version: 11 }),
        });
      }
      return json({ ok: true, data: defaultAdvanceModeView({ mode: "off", version: 10 }) });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(AdvanceModePanel, { saveId: UUID_36 }));

    await waitFor(() => {
      expect(screen.getByTestId("advance-mode-radio-lazy")).not.toBeNull();
    });

    // 选中 lazy 单选框
    fireEvent.click(screen.getByTestId("advance-mode-radio-lazy"));

    // 1. 首次提交：模拟网络异常
    simulateNetworkFail = true;
    fireEvent.click(screen.getByTestId("advance-mode-submit"));

    await waitFor(() => {
      expect(screen.getByTestId("advance-mode-error")).not.toBeNull();
    });
    expect(screen.getByTestId("advance-mode-error").textContent).toContain("Failed to fetch");
    expect(capturedKeys).toHaveLength(1);
    const firstKey = capturedKeys[0];
    expect(firstKey).toMatch(/^am-/);

    // 2. 网络失败后，玩家未修改表单直接重试：复用同一键
    simulateNetworkFail = false;
    fireEvent.click(screen.getByTestId("advance-mode-submit"));

    await waitFor(() => {
      expect(screen.getByTestId("advance-mode-notice")).not.toBeNull();
    });
    expect(capturedKeys).toHaveLength(2);
    // 关键断言：同一次操作网络重试必须复用同一个键！
    expect(capturedKeys[1]).toBe(firstKey);

    // 3. 接下来玩家修改预设，再次提交：应当生成全新的幂等键
    fireEvent.click(screen.getByTestId("advance-preset-radio-每天 3 旬"));
    fireEvent.click(screen.getByTestId("advance-mode-submit"));

    await waitFor(() => {
      expect(capturedKeys).toHaveLength(3);
    });
    // 关键断言：表单内容变化后必须换新键！
    expect(capturedKeys[2]).not.toBe(firstKey);
    expect(capturedKeys[2]).toMatch(/^am-/);

    // 4. 服务端明确返回（如 409 冲突），下次提交即使表单未变也必须生成新键
    let send409 = true;
    const secondFetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/advance-mode") && init?.method === "PUT") {
        const key = String((init?.headers as Record<string, string> | undefined)?.["idempotency-key"] ?? "");
        capturedKeys.push(key);
        if (send409) {
          send409 = false;
          return json({ ok: false, error: "版本不匹配：库中 12，请求 11" }, 409);
        }
        return json({
          ok: true,
          data: defaultAdvanceModeView({ mode: "lazy", xunPerTick: 3, version: 13 }),
        });
      }
      return json({
        ok: true,
        data: defaultAdvanceModeView({ mode: "lazy", xunPerTick: 3, version: 12 }),
      });
    });
    vi.stubGlobal("fetch", secondFetchMock);

    // 点击提交获得 409
    fireEvent.click(screen.getByTestId("advance-mode-submit"));
    await waitFor(() => {
      expect(screen.getByTestId("advance-mode-error")).not.toBeNull();
    });
    const keyAfter409 = capturedKeys[capturedKeys.length - 1];
    expect(keyAfter409).not.toBe(capturedKeys[2]);

    // 再次提交，必须是新键
    fireEvent.click(screen.getByTestId("advance-mode-submit"));
    await waitFor(() => {
      expect(screen.getByTestId("advance-mode-notice")).not.toBeNull();
    });
    const finalKey = capturedKeys[capturedKeys.length - 1];
    expect(finalKey).not.toBe(keyAfter409);
  });

  it("409 版本冲突时展示友好文案并自动重新拉取视图", async () => {
    let getCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/advance-mode") && init?.method === "PUT") {
        return json({ ok: false, error: "版本不匹配：库中 11，请求 10" }, 409);
      }
      getCount++;
      return json({
        ok: true,
        data: defaultAdvanceModeView({ mode: "off", version: getCount > 1 ? 11 : 10 }),
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(AdvanceModePanel, { saveId: SAVE_ID }));

    await waitFor(() => {
      expect(screen.getByTestId("advance-mode-submit")).not.toBeNull();
    });

    fireEvent.click(screen.getByTestId("advance-mode-submit"));

    await waitFor(() => {
      expect(screen.getByTestId("advance-mode-error")).not.toBeNull();
    });

    expect(screen.getByTestId("advance-mode-error").textContent).toBe(
      ADVANCE_MODE_VERSION_CONFLICT_MSG,
    );
    expect(screen.getByTestId("advance-mode-error").textContent).toBe("存档已变化，已刷新，请重试");
    // 验证重新执行了 GET 拉取
    expect(getCount).toBe(2);
  });

  it("409 时段节律老存档保护提示让玩家明确选定预设", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/advance-mode") && init?.method === "PUT") {
        return json(
          {
            ok: false,
            error: "本存档是按时段推进，改成按天会覆盖原有节律，请在设置里明确选择一个预设后再切换",
          },
          409,
        );
      }
      return json({
        ok: true,
        data: defaultAdvanceModeView({ mode: "off", cadence: "slots", version: 5 }),
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(AdvanceModePanel, { saveId: SAVE_ID }));

    await waitFor(() => {
      expect(screen.getByTestId("advance-mode-submit")).not.toBeNull();
    });

    fireEvent.click(screen.getByTestId("advance-mode-submit"));

    await waitFor(() => {
      expect(screen.getByTestId("advance-mode-error")).not.toBeNull();
    });

    expect(screen.getByTestId("advance-mode-error").textContent).toBe(
      ADVANCE_MODE_SLOTS_CADENCE_MSG,
    );
  });

  it("slots 档切 lazy 时不自动选预设且禁用保存，明确选定预设后方可提交带 preset 请求", async () => {
    let capturedPutBody: any = null;
    let putCalled = false;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/advance-mode") && init?.method === "PUT") {
        putCalled = true;
        capturedPutBody = JSON.parse(String(init.body));
        return json({
          ok: true,
          data: defaultAdvanceModeView({
            mode: "lazy",
            cadence: "day",
            xunPerTick: 3,
            version: 6,
          }),
        });
      }
      return json({
        ok: true,
        data: defaultAdvanceModeView({ mode: "off", cadence: "slots", version: 5 }),
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(AdvanceModePanel, { saveId: SAVE_ID }));

    await waitFor(() => {
      expect(screen.getByTestId("advance-mode-panel")).not.toBeNull();
    });

    const submitBtn = screen.getByTestId("advance-mode-submit") as HTMLButtonElement;
    // 点击切到 lazy
    fireEvent.click(screen.getByTestId("advance-mode-radio-lazy"));

    // 此时原档为 slots，严禁自动选定预设
    // 1) 节律提示出现
    expect(screen.getByTestId("advance-mode-slots-hint").textContent).toBe(
      SLOTS_CADENCE_SELECT_PRESET_HINT,
    );
    // 2) 保存按钮处于禁用状态
    expect(submitBtn.disabled).toBe(true);

    // 尝试强制触发点击或提交，断言绝不发出 PUT 请求
    fireEvent.click(submitBtn);
    expect(putCalled).toBe(false);

    // 玩家明确点选预设“每天 3 旬”
    fireEvent.click(screen.getByTestId("advance-preset-radio-每天 3 旬"));

    // 选定预设后保存按钮解除禁用
    expect(submitBtn.disabled).toBe(false);

    // 点击保存
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(putCalled).toBe(true);
    });

    expect(capturedPutBody).toEqual({
      mode: "lazy",
      preset: "每天 3 旬",
      expectedVersion: 5,
    });
  });
});
