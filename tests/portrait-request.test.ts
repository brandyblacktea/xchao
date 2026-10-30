import { describe, expect, it } from "vitest";

import { isCurrentTicket, issueTicket, requestIdentity, shouldClearOnSwitch, type RequestClock } from "@/lib/portrait/request";

/**
 * 立绘读取的「代次 + 身份」判定（审阅 F4）。
 *
 * 复现的串图事故：
 * 1. 打开 A，`GET ?character=A` 发出（慢）；
 * 2. 切到 B，`GET ?character=B` 发出（快），B 的图先显示；
 * 3. A 的响应迟到 → 写进状态 → **B 的标题下显示 A 的脸**，甚至 alt 标成「B的立绘」。
 *
 * 修法：每次请求带自增代次 + 身份串，只有「代次仍最新且身份没变」的响应能写入。
 * 这里把判据单独钉住——页面验收证明渲染对，这一组证明**判据本身**对。
 */

const SAVE = "save-1";

describe("代次：晚到的旧请求必须被丢弃", () => {
  it("A 慢 B 快：A 的响应不再是最新代次", () => {
    let clock: RequestClock = { gen: 0, identity: "" };

    // 打开 A
    const a = issueTicket(clock, SAVE, "c_su", 0);
    clock = a.clock;
    expect(isCurrentTicket(clock, a.ticket)).toBe(true);

    // 切到 B（换代次）
    const b = issueTicket(clock, SAVE, "c_qin", 0);
    clock = b.clock;

    // B 先到，可以写入
    expect(isCurrentTicket(clock, b.ticket)).toBe(true);
    // A 迟到，必须丢弃 —— 这就是修复点
    expect(isCurrentTicket(clock, a.ticket), "A 的晚到响应仍被当成有效，会把 A 的图画到 B 名下").toBe(false);
  });

  it("同一个人刷新：旧代次也作废（避免旧数据覆盖新数据）", () => {
    let clock: RequestClock = { gen: 0, identity: "" };
    const first = issueTicket(clock, SAVE, "c_su", 0);
    clock = first.clock;
    const second = issueTicket(clock, SAVE, "c_su", 1); // version 变了
    clock = second.clock;
    expect(isCurrentTicket(clock, second.ticket)).toBe(true);
    expect(isCurrentTicket(clock, first.ticket)).toBe(false);
  });

  it("切回上一个人：更早的同身份请求也不能复活", () => {
    let clock: RequestClock = { gen: 0, identity: "" };
    const a1 = issueTicket(clock, SAVE, "c_su", 0);
    clock = a1.clock;
    const b = issueTicket(clock, SAVE, "c_qin", 0);
    clock = b.clock;
    const a2 = issueTicket(clock, SAVE, "c_su", 0);
    clock = a2.clock;
    // a1 与 a2 身份相同，但代次不同——a1 仍然过期
    expect(a1.ticket.identity).toBe(a2.ticket.identity);
    expect(isCurrentTicket(clock, a1.ticket)).toBe(false);
    expect(isCurrentTicket(clock, a2.ticket)).toBe(true);
  });

  it("卸载/换档后代次继续递增（旧响应全部作废）", () => {
    let clock: RequestClock = { gen: 0, identity: "" };
    const inflight = issueTicket(clock, SAVE, "c_su", 0);
    clock = inflight.clock;
    // 模拟卸载清理：代次 +1
    clock = { ...clock, gen: clock.gen + 1 };
    expect(isCurrentTicket(clock, inflight.ticket)).toBe(false);
  });
});

describe("身份：跨存档也不能串", () => {
  it("同样的人物在不同存档是不同身份", () => {
    expect(requestIdentity("save-1", "c_su", 0)).not.toBe(requestIdentity("save-2", "c_su", 0));
  });

  it("同一存档同一人物不同版本是不同身份", () => {
    expect(requestIdentity(SAVE, "c_su", 0)).not.toBe(requestIdentity(SAVE, "c_su", 1));
  });

  it("身份串为空人物也不含糊（null 与空串等价，不与真 ID 撞）", () => {
    expect(requestIdentity(SAVE, null, 0)).toBe(requestIdentity(SAVE, "", 0));
    expect(requestIdentity(SAVE, null, 0)).not.toBe(requestIdentity(SAVE, "c_su", 0));
  });

  it("人为把代次改成不变时，身份变化仍能挡住（防御性判据）", () => {
    // 假设有人把代次递增去掉（错改），身份检查是最后一道
    const clock: RequestClock = { gen: 1, identity: requestIdentity(SAVE, "c_qin", 0) };
    const stale = { gen: 1, identity: requestIdentity(SAVE, "c_su", 0) };
    expect(isCurrentTicket(clock, stale)).toBe(false);
  });
});

describe("换人时立刻清空", () => {
  it("换到别人 → 清", () => {
    expect(shouldClearOnSwitch(requestIdentity(SAVE, "c_su", 0), requestIdentity(SAVE, "c_qin", 0))).toBe(true);
  });

  it("同一个人换版本 → 也清（旧图可能已经过期）", () => {
    expect(shouldClearOnSwitch(requestIdentity(SAVE, "c_su", 0), requestIdentity(SAVE, "c_su", 1))).toBe(true);
  });

  it("完全相同的身份 → 不清（刷新同一份数据不该闪一下占位）", () => {
    expect(shouldClearOnSwitch(requestIdentity(SAVE, "c_su", 0), requestIdentity(SAVE, "c_su", 0))).toBe(false);
  });
});
