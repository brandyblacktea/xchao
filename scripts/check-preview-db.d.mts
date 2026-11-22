/**
 * `check-preview-db.mjs` 的类型声明。
 *
 * 那份实现刻意零依赖（只用 Node 内置 `node:fs` 与全局 `fetch`，好让运维拿 `node` 直接跑，
 * 不必装 tsx 或 node_modules）。但 TypeScript 需要类型才肯在测试里 import 它，所以单独声明。
 * 声明与实现必须同步——两边不一致时以 `.mjs` 为准（那才是真正跑的那份）。
 */

export interface DbProbe {
  probed: boolean;
  reachable: boolean;
  fingerprint?: string | null;
  hasSysid?: boolean;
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

export interface TargetAuthSpec {
  tokenEnv: string | null;
  tokenFile: string | null;
  cookieEnv: string | null;
  cookieFile: string | null;
}

export interface ParsedCliArgs {
  prodUrl: string;
  previewUrl: string;
  prod: TargetAuthSpec;
  preview: TargetAuthSpec;
}

export interface ResolvedTargetAuth {
  mode: "bearer" | "cookie" | "none";
  source: string;
  headers: Record<string, string>;
}

export class CliInputError extends Error {}

export function decide(prod: DbProbe | null, preview: DbProbe | null): Verdict;
export function parseCliArgs(argv: string[]): ParsedCliArgs;
export function resolveTargetAuth(
  target: "prod" | "preview",
  spec: TargetAuthSpec,
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): ResolvedTargetAuth;
export function probeTarget(
  baseUrl: string,
  auth?: ResolvedTargetAuth,
  timeoutMs?: number,
): Promise<DbProbe | null>;
