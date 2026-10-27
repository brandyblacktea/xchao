import { describe, expect, it } from "vitest";

import { safeNextPath } from "@/auth/redirect";

describe("登录后跳转路径白名单", () => {
  it("站内路径原样放行", () => {
    expect(safeNextPath("/")).toBe("/");
    expect(safeNextPath("/court/abc-123")).toBe("/court/abc-123");
    expect(safeNextPath("/court/abc/memorials?status=throne")).toBe(
      "/court/abc/memorials?status=throne",
    );
  });

  it("协议相对地址挡掉（开放重定向最常见的写法）", () => {
    expect(safeNextPath("//evil.com")).toBe("/");
    expect(safeNextPath("///evil.com")).toBe("/");
    expect(safeNextPath("/\\evil.com")).toBe("/");
  });

  it("带 scheme 的绝对地址挡掉", () => {
    expect(safeNextPath("https://evil.com")).toBe("/");
    expect(safeNextPath("http://evil.com")).toBe("/");
    expect(safeNextPath("javascript:alert(1)")).toBe("/");
    expect(safeNextPath("data:text/html,<script>alert(1)</script>")).toBe("/");
  });

  it("编码变体挡掉", () => {
    expect(safeNextPath("/%2F%2Fevil.com")).toBe("/");
    expect(safeNextPath("/%5Cevil.com")).toBe("/");
  });

  it("带控制字符（可做响应头注入）挡掉", () => {
    expect(safeNextPath("/court\r\nSet-Cookie: a=b")).toBe("/");
    expect(safeNextPath("/court\n")).toBe("/");
    expect(safeNextPath("/court\u0000")).toBe("/");
  });

  it("空值、非字符串、相对路径回落", () => {
    expect(safeNextPath(undefined)).toBe("/");
    expect(safeNextPath(null)).toBe("/");
    expect(safeNextPath("")).toBe("/");
    expect(safeNextPath("court/1")).toBe("/");
  });

  it("超长路径挡掉", () => {
    expect(safeNextPath(`/${"a".repeat(3000)}`)).toBe("/");
  });

  it("可指定回落地址", () => {
    expect(safeNextPath("//evil.com", "/court")).toBe("/court");
  });

  it("已登录者回跳登录页不算危险，照放（由页面自己判断是否再跳）", () => {
    expect(safeNextPath("/login")).toBe("/login");
  });
});
