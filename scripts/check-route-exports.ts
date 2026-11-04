/**
 * 路由文件导出审计：`route.ts` 只许导出 HTTP 方法与路由段配置。
 *
 * 多导出一个函数，`next build`（webpack）会由 `next/types` 生成的类型守卫报
 * `Property 'x' is incompatible with index signature`，整包构建失败；
 * Turbopack 不生成同一道守卫，所以这个错误在 `npm run build` 下**看不见**。
 * 拿它当静态闸，不靠构建器差异。
 *
 * 用法：`npx tsx scripts/check-route-exports.ts`
 * 退出码：0 全部合规；1 有违规（逐条打印文件与多余导出名）。
 */
import ts from "typescript";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** Next 允许 `route.ts` 导出的符号：HTTP 方法 + 路由段配置。 */
const ALLOWED = new Set([
  "GET", "HEAD", "OPTIONS", "POST", "PUT", "DELETE", "PATCH",
  "config", "generateStaticParams",
  "instant", "prefetch", "ensureStatic", "unstable_dynamicStaleTime",
  "revalidate", "dynamic", "dynamicParams", "fetchCache",
  "preferredRegion", "runtime", "maxDuration",
]);

function collectRouteFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectRouteFiles(full, out);
    else if (entry.name === "route.ts") out.push(full);
  }
  return out;
}

/** 取一个 `route.ts` 顶层的具名导出（含 `export {} from` 重导出）。 */
function namedExports(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  const names: string[] = [];
  for (const stmt of sf.statements) {
    if (ts.isExportAssignment(stmt)) {
      names.push("default");
      continue;
    }
    if (ts.isExportDeclaration(stmt)) {
      if (!stmt.exportClause) {
        names.push("*");
      } else if (ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) names.push(el.name.text);
      }
      continue;
    }
    const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) ?? [] : [];
    if (!mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (mods.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) {
      names.push("default");
    } else if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) names.push(d.name.text);
      }
    } else if (
      ts.isFunctionDeclaration(stmt) ||
      ts.isClassDeclaration(stmt) ||
      ts.isInterfaceDeclaration(stmt) ||
      ts.isTypeAliasDeclaration(stmt) ||
      ts.isEnumDeclaration(stmt)
    ) {
      if (stmt.name) names.push(stmt.name.text);
    }
  }
  return names;
}

const appDir = path.join(process.cwd(), "src", "app");
const files = collectRouteFiles(appDir).sort();

let violations = 0;
for (const file of files) {
  const exported = namedExports(file, readFileSync(file, "utf8"));
  const extra = exported.filter((n) => !ALLOWED.has(n));
  if (extra.length === 0) continue;
  violations++;
  const rel = path.relative(process.cwd(), file);
  console.log(`FAIL  ${rel}`);
  console.log(`      多余导出：${extra.join("、")}`);
  console.log(`      允许的是：HTTP 方法（GET/POST/…）与路由段配置（runtime/dynamic/…）`);
}

console.log(`\n扫描 ${files.length} 个 route.ts，违规 ${violations} 个。`);
// 正向断言：没扫到文件本身就说明闸没落上，不能报绿。
if (files.length === 0) {
  console.log("FAIL  一个 route.ts 都没扫到，检查目录是否正确。");
  process.exit(1);
}
process.exit(violations === 0 ? 0 : 1);
