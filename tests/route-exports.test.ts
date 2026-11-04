import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

/**
 * `route.ts` 的导出白名单（Next 路由文件约定）。
 *
 * 背景：`npm run build` 走 Turbopack，它**不生成**按路由的类型守卫；webpack 构建
 * 会生成并在 `next/types/app/**\/route.ts` 里断言「只能导出 HTTP 方法与路由段配置」。
 * 于是「在 route.ts 里顺手 `export function` 一个服务函数」会让 webpack 构建整包失败，
 * 而 Turbopack 构建照样绿——CI 因此漏过。
 *
 * 这组测试按同一份白名单静态检查，构建器用哪个都拦得住。
 */

/** Next 允许 route.ts 导出的符号：HTTP 方法 + 路由段配置。 */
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

/**
 * 取顶层具名导出。
 *
 * 用逐行匹配而不是 TypeScript AST：测试里不值得为此引入编译器，
 * 而 route.ts 的导出写法在本仓库只有两种——`export function X` /
 * `export const X` / `export interface X`，以及 `export { X }`。
 */
function exportedNames(source: string): string[] {
  const names: string[] = [];
  const decl = /^\s*export\s+(?:async\s+)?(?:function|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm;
  for (const m of source.matchAll(decl)) names.push(m[1]!);
  const grouped = /^\s*export\s*\{([^}]*)\}/gm;
  for (const m of source.matchAll(grouped)) {
    for (const part of m[1]!.split(",")) {
      const name = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (name) names.push(name);
    }
  }
  if (/^\s*export\s+default\b/m.test(source)) names.push("default");
  if (/^\s*export\s*\*/m.test(source)) names.push("*");
  return names;
}

const appDir = path.join(process.cwd(), "src", "app");

describe("route.ts 只导出 Next 允许的运行时符号", () => {
  const files = collectRouteFiles(appDir).sort();

  it("确实扫到了路由文件（闸没落上时不能算通过）", () => {
    expect(files.length).toBeGreaterThan(40);
  });

  it.each(files.map((f) => [path.relative(process.cwd(), f), f] as const))(
    "%s",
    (_rel, file) => {
      const extra = exportedNames(readFileSync(file, "utf8")).filter((n) => !ALLOWED.has(n));
      expect(extra).toEqual([]);
    },
  );
});

describe("被抽出来的服务函数不在路由里、但仍在原处可用", () => {
  it("annals 路由不再导出 pairByText / inferKind，lib 里可以导入", async () => {
    const route = readFileSync(
      path.join(appDir, "api", "saves", "[id]", "annals", "route.ts"),
      "utf8",
    );
    expect(route).not.toMatch(/export\s+function\s+pairByText/);
    expect(route).not.toMatch(/export\s+function\s+inferKind/);

    const lib = await import("@/lib/annals/pairing");
    expect(typeof lib.pairByText).toBe("function");
    expect(typeof lib.inferKind).toBe("function");
  });

  it("undo 路由不再导出 executeUndo，lib 里可以导入", async () => {
    const route = readFileSync(
      path.join(appDir, "api", "saves", "[id]", "undo", "route.ts"),
      "utf8",
    );
    expect(route).not.toMatch(/export\s+(async\s+)?function\s+executeUndo/);
    expect(route).not.toMatch(/export\s+interface\s+ExecuteUndo/);

    const lib = await import("@/lib/undo/service");
    expect(typeof lib.executeUndo).toBe("function");
  });

  it("organization/apply 路由只导出 POST，服务函数在 lib 里", async () => {
    const route = readFileSync(
      path.join(appDir, "api", "saves", "[id]", "organization", "apply", "route.ts"),
      "utf8",
    );
    expect(route).not.toMatch(/export\s+(async\s+)?function\s+applyOrganizationTx/);
    expect(route).not.toMatch(/export\s+(async\s+)?function\s+executeOrgApply/);

    const lib = await import("@/lib/org/changes/apply-service");
    expect(typeof lib.applyOrganizationTx).toBe("function");
    expect(typeof lib.executeOrgApply).toBe("function");
  });
});
