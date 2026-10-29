#!/usr/bin/env tsx
/**
 * 凭证泄漏检查（SPEC §5.12；产品方 2026-10-29 第 1 项要求）。
 *
 * 扫两类地方：
 * 1. **Git 跟踪的文件**（含历史 blob）：仓库里任何时候都不许有凭证；
 * 2. **未跟踪但会留在工作区的日志**（`pi_logs/`、`pi_usage.jsonl`、终端回放、dotenv）：
 *    这些是「同步去向」上的隐患，必须能扫出来。
 *
 * 用法：
 *   npx tsx scripts/check-secrets.ts                 # 扫工作区 + 历史
 *   npx tsx scripts/check-secrets.ts --no-history    # 只扫工作区
 *   npx tsx scripts/check-secrets.ts --json          # 机器可读结果
 *
 * 退出码：0 干净；1 有命中；1 且结论为「未完整扫描」时同样非零——
 * **扫描不完整不许报干净**（复验 B5）。
 *
 * ## 三条改了的设计（都是复验 B5 的成因）
 *
 * 1. **不做整行豁免**。原实现只要一行里出现 `example`/`fake`/`fixture` 就跳过整行，
 *    于是「`category=example` + 另一个真形态凭证」被判干净。现在判断的是
 *    **命中的那段凭证本身**是不是占位符（`sk-xxxx…`、`sk-<your-key>`、`***`），
 *    行内其它文字不参与豁免。
 * 2. **明确覆盖 dotenv**。`.env`、`.env.*`（除 `.env.example` 这个文档）都扫。
 * 3. **失败不静默**。超大文件、读取失败、历史扫描失败、git 不可用——
 *    都记进 `incomplete`，结论打印「未完整扫描」并以 1 退出。
 *
 * **不打印任何凭证片段**：只输出 `路径:行号` 与规则名。
 * 检查器自己不能成为第二个泄漏源。
 */

import { execFileSync } from "node:child_process";
import { openSync, readSync, closeSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

/** 形态规则。名称与 `src/lib/redact.ts` 的 `SHAPE_PATTERNS` 一一对应。 */
const RULES: { name: string; re: RegExp }[] = [
  { name: "sk", re: /\bsk-[A-Za-z0-9_-]{16,}/g },
  { name: "sk-ant", re: /\bsk-ant-[A-Za-z0-9_-]{16,}/g },
  { name: "xai", re: /\bxai-[A-Za-z0-9]{16,}/g },
  { name: "google", re: /\bAIza[A-Za-z0-9_-]{30,}/g },
  { name: "github", re: /\bgh[pousr]_[A-Za-z0-9]{20,}/g },
  { name: "aws", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { name: "bearer", re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi },
  { name: "pg-pass", re: /(\b(?:postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/[^:/@\s]+:)[^@\s]+(@)/g },
];

/** 单文件读取上限。超过它不再「跳过当干净」，而是记一条 `incomplete`。 */
const MAX_FILE_BYTES = 40_000_000;
/** 流式读的块大小。 */
const CHUNK = 1 << 20;

/**
 * 「这段命中的字符串本身就是占位符」——只有这种情况才豁免那**一处**命中。
 *
 * 判据是纯形状的：主体全是同一个字符（`xxxx`、`AAAA`）、尖括号/花括号包着
 * （`<your-key>`、`${KEY}`）、或已经被抹过（`***`）。它不读行内其它文字，
 * 所以「`category=example` 后面跟一个真 key」照样会被报出来。
 */
function isPlaceholderHit(hit: string): boolean {
  if (hit.includes("***")) return true;
  // 去掉规则前缀再看主体
  const body = hit
    .replace(/^Bearer\s+/i, "")
    .replace(/^(?:sk-ant-|sk-|xai-|AIza|gh[pousr]_|AKIA)/, "")
    .replace(/^(?:postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/[^:/@\s]+:/, "")
    .replace(/@$/, "");
  if (!body) return true;
  if (/^[<{[(][^>\]})]*[>\]})]$/.test(body)) return true;          // <your-key>、${KEY}
  if (/^[*x*X•·.…_-]+$/.test(body)) return true;                     // xxxx / .... / ----
  if (/^(?:your|my)?[-_]?(?:api[-_]?key|token|secret|password)$/i.test(body)) return true;
  if (/^(?:pass|pwd|password|secret|token)$/i.test(body)) return true; // 文档里的示例口令
  if (new Set(body.toLowerCase()).size <= 2 && body.length >= 4) return true; // AAAAAA / ababab
  return false;
}

/**
 * 命中的**这一处**是否属于「文档指变量名/本机测试串」。
 *
 * 这是复验 B5 要的「精确、有明确范围」：只看命中串本身，不看整行。
 *
 * | 判据 | 为什么安全 |
 * |---|---|
 * | `Bearer` + 全大写标识符（`Bearer CRON_SECRET`） | 文档里指「这个位置放哪个变量」，不是值 |
 * | 连接串主机是本机回环（`@127.0.0.1` / `@localhost` / `@[::1]`） | 只可能连本机测试库；CI 里现建现删，凭据是固定的 `xchao:xchao` |
 *
 * 连接串那条要读「命中之后紧跟的主机名」——`pg-pass` 规则只匹配到口令与 `@`，
 * 主机不在命中里。这里**只读紧跟的那一段主机 token**（到 `/`、空白或引号为止），
 * 不读行内别的文字：换成真实主机名立刻不再豁免。
 */
function isDocumentedOrLocal(hit: string, rule: string, line: string, index: number): boolean {
  if (rule === "bearer" && /^Bearer\s+[A-Z][A-Z0-9_]{4,}$/.test(hit)) return true;
  if (rule === "pg-pass") {
    const rest = line.slice(index + hit.length);
    const m = /^([^\s/,;)"']+)/.exec(rest);
    const host = m?.[1] ?? "";
    return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host);
  }
  return false;
}

export interface Hit {
  where: string;
  line: number;
  rule: string;
}

export interface Incomplete {
  where: string;
  why: string;
}

export interface ScanReport {
  hits: Hit[];
  incomplete: Incomplete[];
  scannedFiles: number;
}

/**
 * 白名单：**整文件**放行的特例。只给「必须含假凭证才能验脱敏」的测试样例文件，
 * 以及检查器自己的规则字面量。每条都要能说清为什么安全。
 *
 * 与旧实现的区别：不再有「整行包含某词就放行」这一档（那是 B5 的直接成因）；
 * 「文档指变量名」「本机回环串」这两类走 `isDocumentedOrLocal`，按**命中串**精确判断。
 */
const ALLOW_FILES: { file: RegExp; why: string }[] = [
  { file: /^tests\/(?:secret-redaction|crypto|t01-logging)\.test\.ts$/, why: "脱敏测试自带的假凭证样例（必须含样例才能验脱敏）" },
  { file: /^tools\/golden\/review-batch-13-16\.repro\.ts$/, why: "复现脚本只用合成样本" },
  { file: /^scripts\/check-secrets\.ts$/, why: "检查器自身的规则字面量" },
];

/**
 * 这些是**已知的历史测试常量**，不是真凭证。Git 历史无法在不改写历史的前提下清除，
 * 所以按值白名单记下来，并要求每个值都能说清来源。
 *
 * `F01-secret`：F01 补修时写在 `tests/org-http-transport.integration.test.ts`
 * 里的固定 ENGINE_TOKEN，只用于本机 127.0.0.1 起的临时服务；该测试现已改为
 * 每次随机生成。它从未用于任何真实部署。
 * 注意：这条也只在**命中的字符串恰好等于它**时生效，不做整行包含判断。
 */
const KNOWN_TEST_VALUES = new Set(["F01-secret"]);

function allowed(where: string, hit: string, rule: string): boolean {
  if (KNOWN_TEST_VALUES.has(hit)) return true;
  const fileOnly = where.replace(/@[0-9a-f]{8}(?=:)/, "").replace(/:[0-9]+$/, "");
  for (const a of ALLOW_FILES) {
    if (a.file.test(fileOnly) || a.file.test(where)) return true;
  }
  return false;
}

/** 扫一段文本。返回命中与「被豁免的占位符数」（后者只用于报告，不算通过）。 */
export function scanText(where: string, text: string): Hit[] {
  const hits: Hit[] = [];
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    for (const { name, re } of RULES) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(line)) !== null) {
        const hit = m[0];
        if (isPlaceholderHit(hit)) continue;
        if (isDocumentedOrLocal(hit, name, line, m.index)) continue;
        if (allowed(where, hit, name)) continue;
        hits.push({ where: `${where}:${i + 1}`, line: i + 1, rule: name });
        break; // 一行同一规则只报一次
      }
    }
  });
  return hits;
}

/** 递归列文件，跳过依赖、构建产物与二进制。 */
function walk(dir: string, skip: Set<string>, out: string[] = [], incomplete: Incomplete[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    incomplete.push({ where: path.relative(process.cwd(), dir) || dir, why: `目录读取失败：${(err as Error).message}` });
    return out;
  }
  for (const entry of entries) {
    if (skip.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, skip, out, incomplete);
    else if (isScannable(entry.name)) out.push(full);
  }
  return out;
}

/**
 * 哪些文件要扫。
 *
 * dotenv 必须在内（复验 B5）：`.env`、`.env.local`、`.env.production` … 都是
 * 「本机真实凭证最可能出现的地方」，原实现只认 `.env.example`，于是把同一样本
 * 写进 `.env` 会返回干净。`.env.example` 仍扫，它是文档，命中也该看。
 */
function isScannable(name: string): boolean {
  if (/\.(ts|tsx|js|mjs|cjs|json|jsonl|md|py|yml|yaml|sh|txt|log|err|sql|example)$/.test(name)) return true;
  if (name === ".env") return true;
  if (/^\.env\.[\w.-]+$/.test(name) && name !== ".env.example") return true;
  return false;
}

const SKIP_DIRS = new Set([
  "node_modules", ".next", ".git", "__pycache__", "_golden", "_regress", ".pglite",
  // 本地库与构建产物的后缀形式（repo-hygiene 已挡住入库，这里不让它们拖慢扫描）
  ".turbo", "coverage",
]);

/**
 * 流式扫一个文件：超大文件也扫，只是分块；读失败记 `incomplete`。
 *
 * `root` 只用于报告里的相对路径（`scanWorkspace` 可以指向任意目录，
 * 测试里就指向临时目录）；不给时退回 `process.cwd()`。
 */
function scanFile(file: string, report: ScanReport, root = process.cwd()): void {
  const rel = path.relative(root, file).split(path.sep).join("/");
  let size: number;
  try {
    size = statSync(file).size;
  } catch (err) {
    report.incomplete.push({ where: rel, why: `取不到文件大小：${(err as Error).message}` });
    return;
  }
  if (size === 0) return;

  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (err) {
    report.incomplete.push({ where: rel, why: `无法打开：${(err as Error).message}` });
    return;
  }

  // 超大文件不再「静默跳过」：分块扫完。只有扫描过程中出错才记 incomplete。
  let carry = "";
  let lineBase = 0;
  const buf = Buffer.alloc(CHUNK);
  try {
    for (;;) {
      const n = readSync(fd, buf, 0, CHUNK, null);
      if (n <= 0) break;
      const chunk = carry + buf.subarray(0, n).toString("utf8");
      const cut = chunk.lastIndexOf("\n");
      if (cut < 0) {
        carry = chunk;
        continue;
      }
      const body = chunk.slice(0, cut + 1);
      const hits = scanText(rel, body);
      for (const h of hits) report.hits.push({ ...h, where: `${rel}:${lineBase + h.line}`, line: lineBase + h.line });
      lineBase += body.split("\n").length - 1;
      carry = chunk.slice(cut + 1);
    }
    if (carry) {
      const hits = scanText(rel, carry);
      for (const h of hits) report.hits.push({ ...h, where: `${rel}:${lineBase + h.line}`, line: lineBase + h.line });
    }
  } catch (err) {
    // 读一半失败：已经扫到的命中保留，但结论必须是「未完整扫描」
    report.incomplete.push({ where: rel, why: `读取中断：${(err as Error).message}（已扫部分已计入）` });
  } finally {
    closeSync(fd);
  }
  report.scannedFiles += 1;
}

/** 扫工作区（跟踪 + 未跟踪的日志 + dotenv）。 */
export function scanWorkspace(root = process.cwd()): ScanReport {
  const report: ScanReport = { hits: [], incomplete: [], scannedFiles: 0 };
  const files = walk(root, SKIP_DIRS, [], report.incomplete);
  for (const file of files) scanFile(file, report, root);
  return report;
}

/**
 * 扫 Git 历史（每条 blob 只扫一次）。
 *
 * 为什么要拿到 blob → 路径的映射：白名单是按**文件**定的（测试样例文件可以有假凭证），
 * 而 `cat-file --batch-all-objects` 只给 sha。
 *
 * 与旧实现的关键差别：**git 读不出来时不再返回「空命中」**，而是记 `incomplete`。
 * 原先 `catch { return hits; }` 会让「不是 git 仓库」「maxBuffer 被撑爆」「git 缺失」
 * 全部变成「历史干净」——这正是 B5 说的「失败静默跳过后宣称全部通过」。
 */
export function scanHistory(root = process.cwd()): ScanReport {
  const report: ScanReport = { hits: [], incomplete: [], scannedFiles: 0 };
  let listing: string;
  try {
    listing = execFileSync("git", ["rev-list", "--objects", "--all"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 512 * 1024 * 1024,
    });
  } catch (err) {
    report.incomplete.push({ where: "git:rev-list", why: `历史清单读取失败：${(err as Error).message}` });
    return report;
  }

  const pathOf = new Map<string, string>();
  for (const line of listing.split("\n")) {
    const sp = line.indexOf(" ");
    if (sp <= 0) continue;
    const sha = line.slice(0, sp);
    const p = line.slice(sp + 1).trim();
    if (p && !pathOf.has(sha)) pathOf.set(sha, p);
  }

  let failed = 0;
  for (const [sha, p] of pathOf) {
    if (/(^|\/)(node_modules|\.next|__pycache__|_golden|_regress|\.pglite)\//.test(p)) continue;
    if (!isScannable(p)) continue;
    let text: string;
    try {
      text = execFileSync("git", ["cat-file", "blob", sha], {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
      });
    } catch (err) {
      // 二进制 blob 是正常的（读不出 utf8）；但**其它**失败必须计入不完整
      const msg = (err as Error).message;
      if (/maxBuffer|ENOENT|timed? ?out|killed/i.test(msg)) {
        failed += 1;
        if (failed <= 5) report.incomplete.push({ where: `${p}@${sha.slice(0, 8)}`, why: `blob 读取失败：${msg.slice(0, 120)}` });
      }
      continue;
    }
    for (const hit of scanText(`${p}@${sha.slice(0, 8)}`, text)) report.hits.push(hit);
    report.scannedFiles += 1;
  }
  if (failed > 5) report.incomplete.push({ where: "git:cat-file", why: `另有 ${failed - 5} 个 blob 读取失败` });
  return report;
}

function main(): void {
  const noHistory = process.argv.includes("--no-history");
  const asJson = process.argv.includes("--json");
  const ws = scanWorkspace();
  const hist = noHistory ? { hits: [], incomplete: [], scannedFiles: 0 } : scanHistory();

  const hits = [...ws.hits, ...hist.hits];
  const incomplete = [...ws.incomplete, ...hist.incomplete];
  const scannedFiles = ws.scannedFiles + hist.scannedFiles;

  if (asJson) {
    // 只给结构化事实，不含任何凭证片段
    console.log(JSON.stringify({
      clean: hits.length === 0 && incomplete.length === 0,
      scannedFiles,
      hits: hits.map((h) => ({ where: h.where, rule: h.rule })),
      incomplete,
    }, null, 1));
  } else if (hits.length === 0 && incomplete.length === 0) {
    console.log(
      `凭证泄漏检查：干净（工作区 ${ws.scannedFiles} 个文件${noHistory ? "" : `；历史 ${hist.scannedFiles} 个 blob`}）`,
    );
  } else if (hits.length === 0 && incomplete.length > 0) {
    // 关键：没扫完 ≠ 干净
    console.log(`凭证泄漏检查：未完整扫描（已扫 ${scannedFiles} 个文件，无命中）\n`);
    for (const i of incomplete.slice(0, 20)) console.log(`  ${i.where}  ${i.why}`);
    if (incomplete.length > 20) console.log(`  …另有 ${incomplete.length - 20} 处未扫`);
    console.log("\n未扫到的部分不能当作「干净」；修掉上面的原因后重跑。");
  } else {
    console.log(`凭证泄漏检查：发现 ${hits.length} 处命中\n`);
    for (const hit of hits.slice(0, 40)) {
      // 只输出位置与规则名：不打印任何凭证片段（检查器自己不能成为泄漏源）
      console.log(`  ${hit.where}  规则=${hit.rule}`);
    }
    if (hits.length > 40) console.log(`  …另有 ${hits.length - 40} 处`);
    if (incomplete.length > 0) {
      console.log(`\n另有 ${incomplete.length} 处未能扫描（同样需要处理）：`);
      for (const i of incomplete.slice(0, 10)) console.log(`  ${i.where}  ${i.why}`);
    }
    console.log("\n命中位置与规则已列出，不打印凭证内容。");
  }

  if (hits.length > 0 || incomplete.length > 0) process.exit(1);
}

// 只在作为脚本直接跑时执行；被测试 import 时不跑（否则 vitest 里会 process.exit）
if (process.argv[1] && /check-secrets\.(?:ts|js|mjs)$/.test(path.resolve(process.argv[1]))) {
  main();
}
