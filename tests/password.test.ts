import { describe, expect, it } from "vitest";

import { comparePassword, normalizePassword } from "@/auth/password";

describe("口令比对", () => {
  it("正确口令通过", () => {
    expect(comparePassword("嘉靖四十五年", "嘉靖四十五年")).toBe(true);
  });

  it("错误口令不通过", () => {
    expect(comparePassword("嘉靖四十四年", "嘉靖四十五年")).toBe(false);
  });

  it("未设置口令时一律不通过（放行与否由环境决定，不在这里开口子）", () => {
    expect(comparePassword("", "")).toBe(false);
    expect(comparePassword("随便什么", "")).toBe(false);
  });

  it("长度不同的口令不会抛错", () => {
    expect(() => comparePassword("短", "很长很长很长很长的口令")).not.toThrow();
    expect(comparePassword("短", "很长很长很长很长的口令")).toBe(false);
  });

  it("大小写与空格都要敏感", () => {
    expect(comparePassword("Abc", "abc")).toBe(false);
    expect(comparePassword(" abc", "abc")).toBe(false);
    expect(comparePassword("abc ", "abc")).toBe(false);
  });

  it("Unicode 组合形式不同但等价（NFC/NFD）应视为同一口令", () => {
    const nfc = "口令é";
    const nfd = "口令e\u0301";
    expect(nfc).not.toBe(nfd);
    expect(normalizePassword(nfd)).toBe(normalizePassword(nfc));
    expect(comparePassword(nfd, nfc)).toBe(true);
  });

  it("中文口令正常比对", () => {
    expect(comparePassword("奉天承运皇帝诏曰", "奉天承运皇帝诏曰")).toBe(true);
    expect(comparePassword("奉天承运皇帝诏日", "奉天承运皇帝诏曰")).toBe(false);
  });
});
