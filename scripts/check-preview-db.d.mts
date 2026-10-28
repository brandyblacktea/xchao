/**
 * `check-preview-db.mjs` 的类型声明。
 *
 * 那份实现刻意零依赖（只用全局 fetch，好让站主拿 `node` 直接跑，不必装 tsx 或
 * node_modules）。但 TypeScript 需要类型才肯在测试里 import 它，所以单独声明。
 * 声明与实现必须同步——两边不一致时以 `.mjs` 为准（那才是真正跑的那份）。
 */

export interface DbProbe {
  probed: boolean;
  reachable: boolean;
  /** 稳定身份：[system_identifier, current_database()] 的哈希；取不到为 null */
  fingerprint?: string | null;
  hasSysid?: boolean;
  /**
   * 连接域名的哈希（不含原文）。**不参与 fingerprint**。
   * 用途：两侧 fingerprint 相同时，用它区分「同一个库」与
   * 「同实例的不同 Neon 分支」（分支各有自己的 compute endpoint）。
   */
  endpoint?: string | null;
  users?: number;
  saves?: number;
  events?: number;
  reason?: string;
}

export interface Verdict {
  verdict: "isolated" | "shared" | "unknown";
  message: string;
  prod?: DbProbe;
  preview?: DbProbe;
}

export function decide(prod: DbProbe | null, preview: DbProbe | null): Verdict;
