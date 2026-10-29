#!/usr/bin/env tsx
/**
 * 凭证泄漏检查（SPEC §5.12；产品方 2026-10-29 第 1 项要求）。
 *
 * 扫两类地方：
 * 1. **Git 跟踪的文件**（含历史 blob）：仓库里任何时候都不许有凭证；
 * 2. **未跟踪但会留在工作区的日志**（`pi_logs/`、`pi_usage.jsonl`、终端回放）：
 *    这些是「同步去向」上的隐患，必须能扫出来。
 *
 * 为什么两处都要扫：只扫跟踪文件，漏掉「日志里已经有 key、只是还没 add」这种情形；
 * 只扫工作区，漏掉「历史上提交过」这种已经泄漏的事实。
 *
 * 用法：
 *   npx tsx scripts/check-secrets.ts            # 扫工作区 + 历史
 *   npx tsx scripts/check-secrets.ts --no-history  # 只扫工作区（CI 里省时间）
 *
 * 退出码：0 干净；1 有命中（CI 里就是红）。
 *
 * **不打印命中的完整内容**：只打印文件与行号，以及命中串的前 12 个字符。
 * 检查器自己不能成为第二个泄漏源。
 */

import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

import { scrubShapes } from "../src/lib/redact";

const ROOT = process.cwd();

/**
 * 判定「这段文本是不是凭证」。
 *
 * 复用 `redact.ts` 的形态表：**检查与脱敏用同一份规则**。
 * 如果检查器自己另写一套正则，就会出现「脱敏没脱干净但检查说干净」
 * 或反过来的假警报——这正是本项目反复吃亏的那类分叉。
 */
function hasCredential(text: string): boolean {
  return scrubShapes(text) !== text;
}

/** 明显的占位符/样例，不算泄漏。 */
const PLACEHOLDER = /(xxxx|\*\*\*|<[a-z-]+>|your[-_]?key|example|placeholder|…|test\.invalid|dummy|fake|fixture)/i;

/**
 * 白名单：**形状像凭证、但按定义不是秘密**的东西。每一条都要能说清为什么安全，
 * 否则就是在给自己开后门。
 *
 * | 规则 | 为什么安全 |
 * |---|---|
 * | 本机回环地址上的连接串（`@127.0.0.1` / `@localhost` / `@[::1]`） | 只可能连本机测试库；CI 里现建现删，凭据是固定的 `xchao:xchao` |
 * | `Bearer` 后面跟的是**大写标识符**（如 `Bearer CRON_SECRET`） | 文档里指「这个位置放哪个变量」，不是值 |
 * | 本文件的测试样例文件（`tests/secret-redaction.test.ts` / `tests/crypto.test.ts`） | 它们**必须**含样例凭证才能验脱敏；样例都是现造的假串 |
 */
const ALLOW: { pattern: RegExp; why: string }[] = [
  { pattern: /:\/\/[^/\s@]+@(?:127\.0\.0\.1|localhost|\[::1\]):\d+\//, why: "本机测试库连接串" },
  { pattern: /Bearer\s+[A-Z][A-Z0-9_]{4,}\b/, why: "文档指变量名，不是值" },
  { pattern: /^tests\/(?:secret-redaction|crypto)\.test\.ts/, why: "脱敏测试自带的假凭证样例" },
];

/**
 * 这些是**已知的历史测试常量**，不是真凭证。Git 历史无法在不改写历史的前提下清除，
 * 所以按值白名单记下来，并要求「每个值都能说清来源」。
 *
 * `F01-secret`：F01 补修时写在 `tests/org-http-transport.integration.test.ts`
 * 里的固定 ENGINE_TOKEN，只用于本机 127.0.0.1 起的临时服务；该测试现已改为
 * 每次随机生成（见同一文件的当前版本）。它从未用于任何真实部署。
 */
const KNOWN_TEST_VALUES = ["F01-secret"];

function allowed(where: string, line: string): boolean {
  // 历史扫描的 where 形如 `tests/crypto.test.ts@26926e00:137`——把 `@sha` 去掉再比
  const fileOnly = where.replace(/@[0-9a-f]{8}(?=:)/, "").replace(/:[0-9]+$/, "");
  if (ALLOW.some((a) => a.pattern.test(fileOnly) || a.pattern.test(where) || a.pattern.test(line))) return true;
  return KNOWN_TEST_VALUES.some((v) => line.includes(v));
}

function lines(text: string): string[] {
  return text.split("\n");
}

interface Hit {
  where: string;
  detail: string;
}

/** 扫一个文件内容。 */
function scanText(where: string, text: string): Hit[] {
  const hits: Hit[] = [];
  lines(text).forEach((line, i) => {
    if (!hasCredential(line)) return;
    if (PLACEHOLDER.test(line)) return;
    if (allowed(where, line)) return;
    // 用 scrubShapes 抹一遍再比对，取出命中位置附近的一小段（前 12 字符）
    const idx = findFirstCredentialIndex(line);
    const snippet = idx >= 0 ? line.slice(idx, idx + 12) : "";
    hits.push({ where: `${where}:${i + 1}`, detail: snippet });
  });
  return hits;
}

/** 找到第一个被抹掉的位置（`scrubShapes` 之后与原文第一次不同的位置）。 */
function findFirstCredentialIndex(line: string): number {
  const masked = scrubShapes(line);
  if (masked === line) return -1;
  for (let i = 0; i < Math.min(line.length, masked.length); i += 1) {
    if (line[i] !== masked[i]) return i;
  }
  return 0;
}

/** 递归列文件，跳过依赖、构建产物与二进制。 */
function walk(dir: string, skip: Set<string>, out: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (skip.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, skip, out);
    else if (/\.(ts|tsx|js|mjs|cjs|json|jsonl|md|py|yml|yaml|sh|txt|log|err|sql|example)$/.test(entry.name)
      || entry.name === ".env.example") {
      out.push(full);
    }
  }
  return out;
}

const SKIP_DIRS = new Set(["node_modules", ".next", ".git", "__pycache__", "_golden", "_regress", ".pglite"]);

/** 扫工作区（跟踪 + 未跟踪的日志）。 */
function scanWorkspace(): Hit[] {
  const hits: Hit[] = [];
  for (const file of walk(ROOT, SKIP_DIRS)) {
    let text: string;
    try {
      if (statSync(file).size > 40_000_000) continue; // 超大文件跳过，另行人工看
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    hits.push(...scanText(path.relative(ROOT, file), text));
  }
  return hits;
}

/**
 * 扫 Git 历史（每条 blob 只扫一次）。
 *
 * 为什么要拿到 blob → 路径的映射：白名单是按**文件**定的（测试样例文件可以有假凭证），
 * 而 `cat-file --batch-all-objects` 只给 sha。没有路径，历史扫描就会把
 * `tests/crypto.test.ts` 里的历史版本一律报成泄漏，红灯一多就没人看了。
 *
 * 用 `git rev-list --objects --all`：它输出 `<sha> <path>`，blob 那条的 path 就是文件路径。
 * 同一 blob 被多次改名时取第一个路径即可。
 */
function scanHistory(): Hit[] {
  const hits: Hit[] = [];
  let listing: string;
  try {
    listing = execFileSync("git", ["rev-list", "--objects", "--all"], {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 128 * 1024 * 1024,
    });
  } catch {
    return hits; // 不是 git 仓库就跳过（不报错，工作区扫描仍然有效）
  }

  const pathOf = new Map<string, string>();
  for (const line of listing.split("\n")) {
    const sp = line.indexOf(" ");
    if (sp <= 0) continue;
    const sha = line.slice(0, sp);
    const p = line.slice(sp + 1).trim();
    if (p && !pathOf.has(sha)) pathOf.set(sha, p);
  }

  for (const [sha, p] of pathOf) {
    // 与工作区同一套跳过规则：依赖、构建产物、二进制、超大日志
    if (/(^|\/)(node_modules|\.next|__pycache__|_golden|_regress|\.pglite)\//.test(p)) continue;
    if (!/\.(ts|tsx|js|mjs|cjs|json|jsonl|md|py|yml|yaml|sh|txt|log|err|sql|example)$/.test(p)) continue;
    let text: string;
    try {
      text = execFileSync("git", ["cat-file", "blob", sha], {
        cwd: ROOT,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch {
      continue; // 二进制 blob
    }
    for (const hit of scanText(`${p}@${sha.slice(0, 8)}`, text)) hits.push(hit);
  }
  return hits;
}

function main(): void {
  const noHistory = process.argv.includes("--no-history");
  const ws = scanWorkspace();
  const hist = noHistory ? [] : scanHistory();

  const all = [...ws, ...hist];
  if (all.length === 0) {
    console.log(`凭证泄漏检查：干净（工作区 ${walk(ROOT, SKIP_DIRS).length} 个文件${noHistory ? "" : "；历史 blob 全扫"}）`);
    process.exit(0);
  }
  console.log(`凭证泄漏检查：发现 ${all.length} 处命中\n`);
  for (const hit of all.slice(0, 40)) {
    console.log(`  ${hit.where}  ${hit.detail}…`);
  }
  if (all.length > 40) console.log(`  …另有 ${all.length - 40} 处`);
  console.log("\n命中内容不完整打印（检查器自己不能成为泄漏源）。");
  process.exit(1);
}

main();
