import { execSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

/**
 * 仓库卫生：不该入库的东西不许入库。
 *
 * 起因是真实事故——W3 的一次提交把**本地 PGlite 数据库**
 * （`.pglite-w3c/`，1070 个文件、39 MB）带进了仓库。`.gitignore` 当时只写了
 * `.pglite/`，而验收脚本会按需开 `.pglite-w3` 这类带后缀的目录，全部漏网。
 *
 * 这类东西的代价不只是体积：本地库里有试玩档的 world.json 与 idempotency 记录，
 * 一旦进仓库就等于把测试数据当源码发布。
 *
 * 所以两条一起守：忽略规则要覆盖后缀，且**已跟踪文件里**不许出现这些路径。
 */

const ROOT = process.cwd();

/** 这些目录/文件永远不该被跟踪。 */
const FORBIDDEN = [
  { label: "本地 PGlite 库", pattern: /(^|\/)\.pglite/ },
  { label: "Next 构建产物", pattern: /(^|\/)\.next\// },
  { label: "依赖", pattern: /(^|\/)node_modules\// },
  { label: "环境变量文件", pattern: /(^|\/)\.env$/ },
  { label: "金标沙盒", pattern: /^(?:.*\/)?_golden\// },
  { label: "对拍沙盒", pattern: /(^|\/)_regress\// },
];

function trackedFiles(): string[] {
  return execSync("git ls-files", { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
}

describe("已跟踪文件里没有不该入库的东西", () => {
  const files = trackedFiles();

  for (const { label, pattern } of FORBIDDEN) {
    it(`没有${label}`, () => {
      const hits = files.filter((f) => pattern.test(f));
      expect(hits.slice(0, 5), `${label} 被跟踪了 ${hits.length} 个文件`).toEqual([]);
    });
  }

  it("本分支新增的文件里没有 >5MB 的（本地库/构建产物常这么混进来）", () => {
    // 只看**本分支相对 master 新增**的文件：仓库里那些历史遗留的大文件
    // （如 pi_logs/*.jsonl，引擎时代的记录）不归这一期处理，也不该让这条测试
    // 一直红着——红成常态的闸等于没有闸。
    let added: string[] = [];
    try {
      added = execSync("git diff --name-only --diff-filter=A origin/master...HEAD", {
        cwd: ROOT,
        encoding: "utf8",
      })
        .split("\n")
        .filter(Boolean);
    } catch {
      return; // 没有 origin/master 可比时跳过（浅克隆等），不误报
    }
    if (added.length === 0) return;

    const big = added
      .map((file) => {
        try {
          // 用 statSync 而不是 shell 里 `wc -c < "$file"`：后者要拼命令字符串，
          // 文件名一有引号/空格就错位（我第一版就拼出了 `undefined/...` 这种假路径，
          // 于是测试报了一个不存在的 16MB 文件）。
          return { size: statSync(path.join(ROOT, file)).size, file };
        } catch {
          return { size: 0, file }; // 已删掉的文件
        }
      })
      .filter((x) => x.size > 5 * 1024 * 1024);
    expect(
      big.slice(0, 5),
      `新增文件超 5MB：${big.map((x) => `${x.file}(${(x.size / 1048576).toFixed(1)}MB)`).join(", ")}`,
    ).toEqual([]);
  });
});

describe(".gitignore 的 PGlite 规则要覆盖后缀", () => {
  const ignores = (target: string): boolean => {
    try {
      execSync(`git check-ignore -q "${target}"`, { cwd: ROOT });
      return true;
    } catch {
      return false;
    }
  };

  it("裸目录与带后缀的都忽略", () => {
    for (const d of [".pglite", ".pglite-w3", ".pglite-w3c", ".pglite-accept"]) {
      expect(ignores(d), `${d} 应当被忽略`).toBe(true);
    }
  });

  it("规则本身写的是 .pglite*（不是 .pglite/）", () => {
    const gi = readFileSync(path.join(ROOT, ".gitignore"), "utf8");
    expect(gi).toMatch(/^\.pglite\*/m);
  });
});
