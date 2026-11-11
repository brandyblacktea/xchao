// @vitest-environment jsdom

import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CosRoster } from "@/app/court/[saveId]/characters/cos-roster";
import { OrgPanel, type OrgPanelProps } from "@/app/court/[saveId]/characters/org-panel";

const endpoint = "/api/saves/save-1/org/zonghui/cos";
const disabledRoster = { enabled: false, upgradeRequired: false, list: [], stakes: [] };
const enabledRoster = {
  enabled: true,
  upgradeRequired: false,
  list: [
    { id: "C01", name: "丰裕粮行", sector: "粮行", prov: "北直隶", size: "中", val: 50, status: "在营", boss: "王掌柜", blurb: "经营粮米。", hist: ["内部历史不得展示"] },
    { id: "C02", name: "旧布庄", sector: "布庄丝绸", prov: "浙江", size: "小", val: 0, status: "倒闭", boss: "李掌柜", blurb: "旧时布庄。" },
  ],
  stakes: [{ co: "C01", pct: 20, cost: 10, div_acc: 1.5 }, { co: "C99", pct: 5, cost: 0, div_acc: 0 }],
};

function reply(data: unknown) {
  return Response.json({ ok: true, code: 0, data });
}

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => vi.stubGlobal("fetch", fetchMock));
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

describe("总会商号分页", () => {
  it("未开启时只读获取名册并显示开启按钮", async () => {
    fetchMock.mockResolvedValue(reply(disabledRoster));
    render(createElement(CosRoster, { saveId: "save-1" }));
    expect(await screen.findByText("商号名册未开启")).toBeTruthy();
    expect((screen.getByRole("button", { name: "开启商号" }) as HTMLButtonElement).disabled).toBe(false);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(endpoint, expect.objectContaining({ cache: "no-store" }));
  });

  it("已开启时展示名册和持股全部字段及单位，隐藏历史且不提供投资撤资按钮", async () => {
    fetchMock.mockResolvedValue(reply(enabledRoster));
    render(createElement(CosRoster, { saveId: "save-1" }));
    await screen.findByRole("heading", { name: "商号名册" });
    for (const value of ["粮行", "北直隶", "中", "50 万两", "在营", "倒闭", "王掌柜", "简介：经营粮米。", "20%", "10 万两", "1.5 万两", "C99"]) {
      expect(screen.getAllByText(value).length).toBeGreaterThan(0);
    }
    const holding = screen.getByText("20%").closest("li")!;
    expect(within(holding).getByText("丰裕粮行")).toBeTruthy();
    expect(screen.queryByText("内部历史不得展示")).toBeNull();
    expect(screen.queryByRole("button", { name: /投资|撤资|开启商号/ })).toBeNull();
  });

  it("开启成功后重新获取名册，发送幂等键且办理中防止重复点击", async () => {
    let finish!: (response: Response) => void;
    fetchMock.mockResolvedValueOnce(reply(disabledRoster))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(reply(enabledRoster));
    render(createElement(CosRoster, { saveId: "save-1" }));
    const button = await screen.findByRole("button", { name: "开启商号" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((button as HTMLButtonElement).disabled).toBe(true);
    const request = fetchMock.mock.calls[1]![1]!;
    expect(request.method).toBe("POST");
    expect(new Headers(request.headers).get("Idempotency-Key")).toMatch(/^[\da-f-]{36}$/);
    finish(reply({ enabled: true, message: "商号名册开启成功" }));
    await screen.findByRole("heading", { name: "商号名册" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2]![1]?.method).toBeUndefined();
  });

  it("开启失败时原样显示服务端消息，新的开启点击生成新键", async () => {
    const reason = "总会尚未开启，需先开启总会";
    fetchMock.mockResolvedValueOnce(reply(disabledRoster))
      .mockResolvedValue(Response.json({ ok: false, message: reason }, { status: 400 }));
    render(createElement(CosRoster, { saveId: "save-1" }));
    fireEvent.click(await screen.findByRole("button", { name: "开启商号" }));
    expect((await screen.findByText(reason)).textContent).toBe(reason);
    fireEvent.click(screen.getByRole("button", { name: "开启商号" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    const keys = fetchMock.mock.calls.slice(1).map(([, options]) => new Headers(options?.headers).get("Idempotency-Key"));
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("兼容实际接口错误信封，拒办消息不添加前后缀", async () => {
    const reason = "开启商号名册失败，请稍后重试";
    fetchMock.mockResolvedValueOnce(reply(disabledRoster))
      .mockResolvedValueOnce(Response.json({ ok: false, code: 2, error: reason }, { status: 400 }));
    render(createElement(CosRoster, { saveId: "save-1" }));
    fireEvent.click(await screen.findByRole("button", { name: "开启商号" }));
    expect((await screen.findByText(reason)).textContent).toBe(reason);
    expect(screen.queryByRole("heading", { name: "商号名册" })).toBeNull();
  });

  it("网络失败后重试沿用同一个幂等键", async () => {
    fetchMock.mockResolvedValueOnce(reply(disabledRoster))
      .mockRejectedValueOnce(new TypeError("网络中断"))
      .mockResolvedValueOnce(reply({ enabled: true }))
      .mockResolvedValueOnce(reply(enabledRoster));
    render(createElement(CosRoster, { saveId: "save-1" }));
    fireEvent.click(await screen.findByRole("button", { name: "开启商号" }));
    fireEvent.click(await screen.findByRole("button", { name: "重试开启商号" }));
    await screen.findByRole("heading", { name: "商号名册" });
    const keys = fetchMock.mock.calls.filter(([, options]) => options?.method === "POST")
      .map(([, options]) => new Headers(options?.headers).get("Idempotency-Key"));
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it("需要升级时显示原因并禁用开启按钮，不发写请求", async () => {
    fetchMock.mockResolvedValue(reply({ ...disabledRoster, upgradeRequired: true }));
    render(createElement(CosRoster, { saveId: "save-1" }));
    await screen.findByText("需要规则版本升级");
    const button = screen.getByRole("button", { name: "开启商号" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("开启期间发现需要升级时原样显示原因并阻止继续提交", async () => {
    fetchMock.mockResolvedValueOnce(reply(disabledRoster))
      .mockResolvedValueOnce(Response.json({ ok: false, error: "需要规则版本升级" }, { status: 400 }));
    render(createElement(CosRoster, { saveId: "save-1" }));
    fireEvent.click(await screen.findByRole("button", { name: "开启商号" }));
    await screen.findByText("需要规则版本升级");
    expect((screen.getByRole("button", { name: "开启商号" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("读取失败可重新读取，未取得名册前不能开启", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("网络中断")).mockResolvedValueOnce(reply(disabledRoster));
    render(createElement(CosRoster, { saveId: "save-1" }));
    fireEvent.click(await screen.findByRole("button", { name: "重新读取名册" }));
    await screen.findByText("商号名册未开启");
    expect(screen.queryByText("网络中断")).toBeNull();
    expect(fetchMock.mock.calls.every(([, options]) => options?.method !== "POST")).toBe(true);
  });

  it("组织面板可切换到商号分页，切回再进入会刷新名册", async () => {
    fetchMock.mockResolvedValue(reply(disabledRoster));
    const props: OrgPanelProps = {
      saveId: "save-1", enabled: false, saveVersion: 1, orgRevision: null,
      units: [], positions: [], characters: [], appointments: [], draft: null, draftStale: false,
    };
    render(createElement(OrgPanel, props));
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "商号" }));
    await screen.findByText("商号名册未开启");
    expect(screen.queryByRole("region", { name: "组织扩展启用" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "组织与职权" }));
    expect(screen.getByRole("region", { name: "组织扩展启用" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "商号" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });
});
