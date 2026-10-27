import { createHash, timingSafeEqual } from "node:crypto";

/**
 * 访问口令比对（纯函数）。
 *
 * 两个细节：
 * 1. 先各自 sha256 再比，长度恒定，`timingSafeEqual` 不会因长度不同而抛错，
 *    也不会通过「比对耗时」泄漏口令长度。
 * 2. 先做 NFC 归一化：macOS 上输入法可能给出 NFD 组合字符，否则同一串口令会时对时错。
 */
export function normalizePassword(input: string): string {
  return input.normalize("NFC");
}

export function comparePassword(input: string, expected: string): boolean {
  // 未设置口令不等于「空口令可通过」——是否放行由调用方按环境决定（见 env.ts）
  if (expected.length === 0) return false;

  const a = createHash("sha256").update(normalizePassword(input), "utf8").digest();
  const b = createHash("sha256").update(normalizePassword(expected), "utf8").digest();
  return timingSafeEqual(a, b);
}
