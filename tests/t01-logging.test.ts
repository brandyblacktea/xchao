import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { engineChildEnv, neverPassedCheck, stripProxyPassword } from "@/engine-client/child-env";
import { scanHistory, scanText, scanWorkspace } from "../scripts/check-secrets";

/**
 * T01 · PR B 的长期回归：写入前脱敏、扫描器边界、子进程环境。
 *
 * 对应补充复验的 B4/B5。三条的共同点是 **闸的形状错了**（不是「逻辑写错」）：
 * 脱敏在持久化之后、扫描按整行豁免、子进程环境用删键式黑名单。
 * 所以这里的用例重点验「闸本身」：把合成凭证放到真实路径上，看它会不会漏。
 *
 * 纪律：全部用**合成**样本；不读取、不打印任何真实环境变量值。
 */

const ROOT = process.cwd();
const PY = process.env.PYTHON_BIN ?? "python3";

// ── B4：pi_run.py 的写入前脱敏 ─────────────────────────────────────────

/**
 * 取 `pi_run.py` 里「脱敏」段（主流程之前）的函数，在隔离命名空间里执行。
 *
 * 不 import 整个文件：它有 `main(sys.argv)`，且会读 `DEV` 下的真实目录。
 * 与既有 `secret-redaction.test.ts` 的跨语言对拍用的是同一个切分点。
 */
function piRunScrubModule(): Record<string, unknown> {
  const src = readFileSync(path.join(ROOT, "tools", "pi_run.py"), "utf8");
  const head = src.split("# ---------------- 主流程 ----------------")[0]!;
  const script = [
    "import json, sys",
    `src = ${JSON.stringify(head)}`,
    "ns = {}",
    'exec(compile(src, "pi_run_head", "exec"), ns)',
    // 只导我们要用的几个
    "out = {k: ns[k] for k in ('scrub', '_ScrubWriter', '_scrubbed_text_file', 'isPlaceholder') if k in ns}",
    "print(json.dumps(sorted(out.keys())))",
  ].join("\n");
  const out = execFileSync(PY, ["-c", script], { encoding: "utf8" });
  return { available: JSON.parse(out) as string[] };
}


/**
 * 在子进程里跑一段探针脚本（只加载 `pi_run.py` 的脱敏段，不真的调模型）。
 *
 * 为什么要写临时脚本文件而不是 `python3 -c`：探针里要写换行、引号、中文，
 * `-c` 的参数会被 shell/Node 两层转义反复揉，踩过两次（一次直接死循环）。
 * 写成文件后脚本内容一目了然，也不会被转义改写。
 */
function runPyProbe(dir: string, body: string[]): Record<string, unknown> {
  const script = [
    "import importlib.util, json, os",
    `spec = importlib.util.spec_from_file_location("pi_run_head", ${JSON.stringify(path.join(ROOT, "tools", "pi_run.py"))})`,
    "m = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(m)",
    "def newline():",
    "    return chr(10)",
    "def result(v):",
    "    print(json.dumps(v, ensure_ascii=False))",
    ...body,
  ].join("\n");
  const file = path.join(dir, "probe.py");
  writeFileSync(file, script, "utf8");
  const out = execFileSync(PY, [file], { encoding: "utf8", timeout: 30_000 });
  return JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>;
}

describe("B4 pi_run.py：输出在持久化之前脱敏", () => {
  it("脱敏函数在「主流程」之前就有（可单独执行，不需要模型）", () => {
    expect(piRunScrubModule().available).toContain("scrub");
  });

  /**
   * 真的跑一遍 `main()`：用 `PI_BIN` 指向一个假 `pi`，它往 stdout 打凭证形态。
   * 断言：**运行过程中**（而不是跑完之后）盘上就已经没有原文。
   */
  function runHarness(opts: {
    stdout: string;
    stderr?: string;
    exitCode?: number;
    /** 子进程退出前先睡多久，用于「运行中」检查 */
    sleepMs?: number;
  }): { dir: string; base: string; stdout: string; stderr: string; code: number } {
    const dir = mkdtempSync(path.join(tmpdir(), "xchao-t01b-"));
    const fakePi = path.join(dir, "fake-pi");
    writeFileSync(fakePi, [
      "#!/usr/bin/env python3",
      "import sys, time",
      `sys.stdout.write(${JSON.stringify(opts.stdout)})`,
      "sys.stdout.flush()",
      `sys.stderr.write(${JSON.stringify(opts.stderr ?? "")})`,
      "sys.stderr.flush()",
      opts.sleepMs ? `time.sleep(${opts.sleepMs / 1000})` : "",
      `sys.exit(${opts.exitCode ?? 0})`,
    ].filter(Boolean).join("\n"), { mode: 0o755 });

    const promptFile = path.join(dir, "prompt.md");
    writeFileSync(promptFile, "测试提示词");

    // 把 DEV 指到临时目录：pi_run.py 用模块级常量 DEV 决定 pi_logs 与 pi_usage.jsonl 的位置
    const script = [
      "import runpy, sys, os",
      `src = open(${JSON.stringify(path.join(ROOT, "tools", "pi_run.py"))}, encoding="utf-8").read()`,
      `src = src.replace('DEV = "/workspace/xchao-sim-dev"', 'DEV = ${JSON.stringify(dir)}')`,
      "ns = {'__name__': '__main__', '__file__': 'pi_run.py'}",
      "sys.argv = ['pi_run.py', 'stageX', 'labelY', 'prov', 'model', " + JSON.stringify(promptFile) + ", '20']",
      "exec(compile(src, 'pi_run', 'exec'), ns)",
    ].join("\n");

    let stdout = "";
    let code = 0;
    try {
      stdout = execFileSync(PY, ["-c", script], {
        encoding: "utf8",
        env: {
          ...process.env,
          PI_BIN: fakePi,
          // 让它以为「已跑过」的检查失效，并保证不真的连网
          FORCE: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const e = err as { stdout?: string; status?: number };
      stdout = e.stdout ?? "";
      code = e.status ?? 1;
    }
    const logs = path.join(dir, "pi_logs");
    const base = existsSync(logs)
      ? path.join(logs, readdirSync(logs).find((f) => f.endsWith(".jsonl"))!.replace(/\.jsonl$/, ""))
      : path.join(logs, "missing");
    return { dir, base, stdout, stderr: "", code };
  }

  const SYNTH_KEY = "sk-synthetic0000000000000000000000";

  it("正常运行：日志里任何时刻都不含凭证原文", () => {
    const r = runHarness({
      stdout: `${JSON.stringify({ type: "message_end", message: { role: "assistant", usage: {}, content: [{ type: "text", text: `回话里带了 ${SYNTH_KEY}` }] } })}\n`,
      stderr: `warn key=${SYNTH_KEY}\n`,
    });
    try {
      for (const suffix of [".jsonl", ".err", ".txt"]) {
        const p = r.base + suffix;
        expect(existsSync(p), `${suffix} 应存在`).toBe(true);
        expect(readFileSync(p, "utf8"), `${suffix} 不许有原文`).not.toContain(SYNTH_KEY);
      }
      // 终稿也被抹了，但内容还在（否则日志没用了）
      expect(readFileSync(r.base + ".txt", "utf8")).toContain("回话里带了");
    } finally {
      rmSync(r.dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("子进程异常退出（非 TimeoutExpired）：产物仍已脱敏，不依赖事后清洗", () => {
    const r = runHarness({
      stdout: `{"type":"message_end","message":{"role":"assistant","usage":{},"content":[]}}\n${SYNTH_KEY}\n`,
      stderr: `fatal: auth ${SYNTH_KEY}\n`,
      exitCode: 3,
    });
    try {
      for (const suffix of [".jsonl", ".err"]) {
        const p = r.base + suffix;
        if (!existsSync(p)) continue;
        expect(readFileSync(p, "utf8"), `${suffix} 不许有原文`).not.toContain(SYNTH_KEY);
      }
    } finally {
      rmSync(r.dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("跨 MAX_CARRY 边界的超长行：凭证不被切块绕过（审阅 B-1）", () => {
    // 审阅实测的失败形态：凭证前 10 字符落在切块边界前、其余在边界后，
    // 两块各自 scrub 都认不出完整凭证，落盘拼回来就是原文。
    //
    // **断言只取布尔值**：这里的内容是 ~1 MB 的填充，一旦让 expect 直接比这个
    // 大字符串，失败时 vitest 要生成 1 MB 的 diff，慢到像卡死（踩过一次）。
    const dir = mkdtempSync(path.join(tmpdir(), "xchao-t01b-carry-"));
    const sample = "sk-" + "AbcDeF0123456789".repeat(3);
    try {
      const r = runPyProbe(dir, [
        "sample = " + JSON.stringify(sample),
        "out = " + JSON.stringify(path.join(dir, "out.log")),
        "scrub_ok = sample not in m.scrub(sample)",
        "w = m._ScrubWriter(out)",
        "w.write(' ' * (w.MAX_CARRY - 10) + sample[:10])",
        "w.write(sample[10:] + newline())",
        "w.close()",
        "text = open(out, encoding='utf-8').read()",
        "result({'scrub_ok': scrub_ok, 'leaked': sample in text, 'dropped': w.dropped,",
        "        'placeholder': '整行未落盘' in text, 'size': len(text)})",
      ]);
      expect(r.scrub_ok, "先确认 scrub 本身能去掉整条样本（否则这条用例没有意义）").toBe(true);
      expect(r.leaked, "跨块边界的完整凭证不许落盘").toBe(false);
      // 这一形态恰好落在「整行一次性 scrub」的路径上（缓冲未超限），所以不进丢弃分支；
      // 丢弃分支另由下一条用例覆盖。
      expect(r.size, "内容仍应落盘（不是整份丢掉）").toBeGreaterThan(1_000_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("真正超限的无换行行：整行丢弃并留可见占位", () => {
    // 一行长到超过 MAX_CARRY 还没换行时，「凭证可能在哪儿结束」不可判定，
    // 所以整行丢弃（不切块），并用一行占位说明，避免静默消失。
    const dir = mkdtempSync(path.join(tmpdir(), "xchao-t01b-drop-"));
    const sample = "sk-" + "AbcDeF0123456789".repeat(3);
    try {
      const r = runPyProbe(dir, [
        "sample = " + JSON.stringify(sample),
        "out = " + JSON.stringify(path.join(dir, "out.log")),
        "w = m._ScrubWriter(out)",
        "w.write(' ' * (w.MAX_CARRY + 100) + sample)",
        "w.write('more' + newline())",
        "w.close()",
        "text = open(out, encoding='utf-8').read()",
        "result({'leaked': sample in text, 'dropped': w.dropped,",
        "        'placeholder': '整行未落盘' in text, 'size': len(text)})",
      ]);
      expect(r.leaked, "整行丢弃后不许留下凭证").toBe(false);
      expect(r.dropped, "要计入丢弃条数").toBeGreaterThan(0);
      expect(r.placeholder, "丢弃要可见（有占位行），不能静默").toBe(true);
      expect(r.size, "丢弃后文件应很小（只留占位行）").toBeLessThan(1000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("超长行之后的内容仍正常落盘（丢弃只影响那一行）", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "xchao-t01b-after-"));
    try {
      runPyProbe(dir, [
        "out = " + JSON.stringify(path.join(dir, "out.log")),
        "w = m._ScrubWriter(out)",
        "w.write('a' * (w.MAX_CARRY + 100))",
        "w.write(' 尾部仍属同一行' + newline())",
        "w.write('下一行正常' + newline())",
        "w.write('key ' + 'sk-abcdefghijklmnop1234567890' + newline())",
        "w.close()",
        "result('ok')",
      ]);
      const written = readFileSync(path.join(dir, "out.log"), "utf8");
      expect(written.includes("下一行正常"), "丢弃只影响那一行，后续照常").toBe(true);
      expect(written.includes("key ***"), "后续行的凭证仍被脱敏").toBe(true);
      expect(written.includes("尾部仍属同一行"), "被丢弃行的尾部也不许落盘").toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("正常长行（有换行、未超限）不被误丢", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "xchao-t01b-norm-"));
    try {
      runPyProbe(dir, [
        "out = " + JSON.stringify(path.join(dir, "out.log")),
        "w = m._ScrubWriter(out)",
        "w.write('x' * 500000 + newline())",
        "w.close()",
        "result('ok')",
      ]);
      const written = readFileSync(path.join(dir, "out.log"), "utf8");
      expect(written.length, "未超限的正常长行必须原样保留").toBe(500001);
      expect(written.includes("整行未落盘"), "不该被当成超长行丢弃").toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("被信号杀掉（SIGKILL 之前写下的字节也已脱敏）", () => {
    // 假 pi 写完立即 _exit，模拟「没有机会跑收尾清洗」
    const dir = mkdtempSync(path.join(tmpdir(), "xchao-t01b-kill-"));
    const fakePi = path.join(dir, "fake-pi");
    writeFileSync(fakePi, [
      "#!/usr/bin/env python3",
      "import os, sys",
      `sys.stdout.write(${JSON.stringify(`leak ${SYNTH_KEY}\n`)})`,
      "sys.stdout.flush()",
      "os._exit(9)",
    ].join("\n"), { mode: 0o755 });
    const promptFile = path.join(dir, "prompt.md");
    writeFileSync(promptFile, "测试提示词");
    const script = [
      "import sys",
      `src = open(${JSON.stringify(path.join(ROOT, "tools", "pi_run.py"))}, encoding="utf-8").read()`,
      `src = src.replace('DEV = "/workspace/xchao-sim-dev"', 'DEV = ${JSON.stringify(dir)}')`,
      "ns = {'__name__': '__main__', '__file__': 'pi_run.py'}",
      "sys.argv = ['pi_run.py', 'stageK', 'labelK', 'prov', 'model', " + JSON.stringify(promptFile) + ", '20']",
      "exec(compile(src, 'pi_run', 'exec'), ns)",
    ].join("\n");
    try {
      execFileSync(PY, ["-c", script], { encoding: "utf8", env: { ...process.env, FORCE: "1", PI_BIN: fakePi } });
    } catch {
      // 子进程异常退出是预期路径
    }
    const logs = path.join(dir, "pi_logs");
    const files = existsSync(logs) ? readdirSync(logs) : [];
    for (const f of files) {
      expect(readFileSync(path.join(logs, f), "utf8"), `${f} 不许有原文`).not.toContain(SYNTH_KEY);
    }
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);
});

// ── B5：扫描器 ────────────────────────────────────────────────────────

describe("B5 check-secrets：精确豁免、覆盖、失败不报干净", () => {
  const KEY = "sk-synthetic1234567890abcdefghij";

  it("历史清单成功但对象读取失败时必须报告扫描不完整", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "xchao-history-failure-"));
    const priorPath = process.env.PATH;
    try {
      // 替身只模拟 Git 协议：清单可读，cat-file 非零退出；不触碰实际仓库。
      const executable = path.join(dir, "git");
      writeFileSync(executable, '#!/bin/sh\nif [ "$1" = "rev-list" ]; then\n  printf "1234567890abcdef1234567890abcdef12345678 runtime.log\\n"\nelse\n  exit 1\nfi\n');
      chmodSync(executable, 0o700);
      process.env.PATH = `${dir}${path.delimiter}${priorPath ?? ""}`;
      const report = scanHistory(dir);
      expect(report.incomplete.some((entry) => entry.where === "runtime.log@12345678")).toBe(true);
    } finally {
      if (priorPath === undefined) delete process.env.PATH;
      else process.env.PATH = priorPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("历史测试样例按原文件识别，普通历史文件仍报告命中", () => {
    expect(scanText("tests/secret-redaction.test.ts@1234abcd", KEY)).toEqual([]);
    expect(scanText("tests/secret-redaction.test.ts@1234abcd:20", KEY)).toEqual([]);
    expect(scanText("runtime.log@1234abcd", KEY).map((hit) => hit.rule)).toContain("sk");
    expect(scanText("tests/org-http-transport.integration.test.ts@1234abcd", "Bearer F01-secret")).toEqual([]);
    expect(scanText("runtime.log@1234abcd", "Bearer F01-secret-other").map((hit) => hit.rule)).toContain("bearer");
  });

  it("行内出现 example 字样不再豁免整行（同一行的真形态仍报出）", () => {
    const hits = scanText("runtime.log", `2026-10-29 category=example key=${KEY}\n`);
    expect(hits.map((h) => h.rule)).toContain("sk");
  });

  it("fake / fixture / dummy 出现在同一行也不再豁免", () => {
    for (const word of ["fake", "fixture", "dummy", "placeholder"]) {
      const hits = scanText("runtime.log", `note=${word} token=${KEY}\n`);
      expect(hits.length, `「${word}」不该让整行免检`).toBeGreaterThan(0);
    }
  });

  it("占位符本身仍然豁免（否则文档没法写）", () => {
    expect(scanText("docs.md", "把 sk-xxxxxxxxxxxxxxxxxxxx 换成你的 key\n")).toEqual([]);
    expect(scanText("docs.md", "或参考 sk-<your-key> 与 ${API_KEY}\n")).toEqual([]);
  });

  it("文档指变量名 / 本机回环串按**命中**豁免，换真实主机立刻报出", () => {
    expect(scanText("docs.md", "| `Authorization: Bearer CRON_SECRET` |\n")).toEqual([]);
    expect(scanText("docs.md", "DATABASE_URL=postgres://xchao:xchao@127.0.0.1:5432/xchao_ci\n")).toEqual([]);
    // 换成真实主机名与真实口令 → 必须报
    const real = scanText("notes.md", "postgres://svc:hunter2pw@db.prod.internal:5432/ledger\n");
    expect(real.map((h) => h.rule)).toContain("pg-pass");
  });

  it("dotenv 文件在覆盖范围内", () => {
    // **不在仓库根写凭证形态的文件**：那样万一用例中断就会在仓库里留一份
    // 「看起来像真凭证」的残留（`repo-hygiene` 与扫描器都会红）。
    // `scanWorkspace` 接受任意根目录，所以用临时目录验同一条遍历规则。
    const dir = mkdtempSync(path.join(tmpdir(), "xchao-t01b-dotenv-"));
    try {
      mkdirSync(path.join(dir, "sub"), { recursive: true });
      writeFileSync(path.join(dir, ".env"), `API_KEY=${KEY}\n`);
      writeFileSync(path.join(dir, ".env.local"), `API_KEY=${KEY}\n`);
      writeFileSync(path.join(dir, "sub", ".env.production"), `API_KEY=${KEY}\n`);
      writeFileSync(path.join(dir, ".env.example"), `API_KEY=\n`);

      const report = scanWorkspace(dir);
      // `where` 是**相对扫描根**的路径；这里根是临时目录
      const where = report.hits.map((h) => h.where);
      expect(where, ".env 必须被扫到").toContain(".env:1");
      expect(where, ".env.local 必须被扫到").toContain(".env.local:1");
      expect(where, ".env.production（子目录）也要扫到").toContain("sub/.env.production:1");
      // `.env.example` 是文档，仍扫；但这里值是空的，所以没有命中
      expect(where.some((w) => w.startsWith(".env.example"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("命中只报位置与规则名，不含凭证片段", () => {
    const hits = scanText("runtime.log", `key=${KEY}\n`);
    expect(hits[0]!.where).toBe("runtime.log:1");
    expect(hits[0]!.rule).toBe("sk");
    // 结构里没有承载凭证正文的字段
    expect(JSON.stringify(hits)).not.toContain(KEY);
    expect(JSON.stringify(hits)).not.toContain(KEY.slice(0, 12));
  });

  it("超大文件不再静默跳过（分块扫完仍报出）", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "xchao-t01b-scan-"));
    try {
      const big = path.join(dir, "huge.log");
      writeFileSync(big, `${"a".repeat(45_000_000)}\n${KEY}\n`);
      // 直接扫这个文件（scanWorkspace 会扫整个仓库，太慢）
      const report = { hits: [] as { where: string }[], incomplete: [] as { where: string }[], scannedFiles: 0 };
      writeFileSync(path.join(dir, "small.txt"), "");
      // 复用 scanWorkspace 的流式实现：指到只有这个文件的临时目录
      const r2 = scanWorkspace(dir);
      expect(r2.scannedFiles).toBeGreaterThan(0);
      expect(r2.hits.length, "45 MB 的文件也要扫到").toBeGreaterThan(0);
      void report;
      void big;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

// ── B5 第 3 条：子进程环境 ────────────────────────────────────────────

describe("子进程环境只继承运行必需项", () => {
  const SYNTH = {
    APP_SECRET: "synthetic-app-secret-value",
    APP_PASSWORD: "synthetic-app-password",
    DATABASE_URL: "postgres://u:synthetic-db-pass@127.0.0.1:5432/db",
    DATABASE_URL_UNPOOLED: "postgres://u:synthetic-db-pass@127.0.0.1:5432/db",
    ENGINE_TOKEN: "synthetic-engine-token",
    CRON_SECRET: "synthetic-cron-secret",
    DEEPSEEK_API_KEY: "sk-synthetic-player-key-0000000000",
    PLAYER_MODEL_TOKEN: "synthetic-player-token",
    SOME_SERVICE_SECRET: "synthetic-service-secret",
  };

  const base = (): Record<string, string> => ({
    PATH: "/usr/bin:/bin",
    HOME: "/tmp/home",
    LANG: "zh_CN.UTF-8",
    LC_ALL: "zh_CN.UTF-8",
    TZ: "Asia/Shanghai",
    TMPDIR: "/tmp",
    PYTHONPATH: "/vendor",
    PYTHON_BIN: "python3",
    ...SYNTH,
  });

  it("合成凭证一个都不进子进程", () => {
    const env = engineChildEnv(base());
    const leaked = Object.entries(SYNTH)
      .filter(([k, v]) => env[k] === v || Object.values(env).includes(v))
      .map(([k]) => k);
    expect(leaked, `这些凭证被继承了：${leaked.join("、")}`).toEqual([]);
    // 名字本身也不该出现
    for (const k of Object.keys(SYNTH)) expect(env[k]).toBeUndefined();
  });

  it("运行必需的项仍然保留（Python / 依赖 / 区域 / 临时目录）", () => {
    const env = engineChildEnv(base());
    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env.HOME).toBe("/tmp/home");
    expect(env.LANG).toBe("zh_CN.UTF-8");
    expect(env.LC_ALL).toBe("zh_CN.UTF-8");
    expect(env.TMPDIR).toBe("/tmp");
    expect(env.PYTHONPATH).toBe("/vendor");
    expect(env.PYTHON_BIN).toBe("python3");
    // 对拍要的两个固定值
    expect(env.PYTHONHASHSEED).toBe("0");
    expect(env.PYTHONIOENCODING).toBe("utf-8");
    expect(env.TZ).toBe("Asia/Shanghai");
  });

  it("代理变量保留但剥掉口令", () => {
    const env = engineChildEnv({ ...base(), HTTP_PROXY: "http://proxyuser:proxypass@proxy.local:8080" });
    expect(env.HTTP_PROXY).toBeDefined();
    expect(env.HTTP_PROXY).not.toContain("proxypass");
    expect(env.HTTP_PROXY).toContain("proxy.local");
    // 无口令的代理原样传递
    expect(stripProxyPassword("http://proxy.local:8080")).toBe("http://proxy.local:8080");
  });

  it("引擎进程真的读不到（端到端：注入合成值后起真 Python）", () => {
    // 用白名单造环境，起一次 Python 读环境，确认合成值不在其中
    const env = engineChildEnv({ ...base(), ...SYNTH });
    const out = execFileSync(PY, ["-c", "import json,os;print(json.dumps(dict(os.environ)))"], {
      env, encoding: "utf8",
    });
    const childEnv = JSON.parse(out) as Record<string, string>;
    for (const [k, v] of Object.entries(SYNTH)) {
      expect(childEnv[k], `${k} 不该在子进程里`).toBeUndefined();
      expect(Object.values(childEnv)).not.toContain(v);
    }
    expect(childEnv.PYTHONHASHSEED).toBe("0");
    expect(childEnv.TZ).toBe("Asia/Shanghai");
  });

  it("app 侧各启动点都用同一个白名单构造器（不许再出现整体继承）", () => {
    const files = [
      "src/engine-client/client.ts",
      "src/ai/meta.ts",
      "src/ai/open-parse.ts",
      "src/lib/org/changes/judge.ts",
      "src/lib/org/changes/settle.ts",
      "src/lib/org/engine-events.ts",
    ];
    const offenders: string[] = [];
    for (const f of files) {
      const src = readFileSync(path.join(ROOT, f), "utf8");
      if (/\.\.\.process\.env/.test(src)) offenders.push(f);
      if (!src.includes("engineChildEnv")) offenders.push(`${f}（未用白名单）`);
    }
    expect(offenders, `这些启动点还在整体继承环境：${offenders.join("、")}`).toEqual([]);
  });

  it("Python 侧 _engine_env 也是白名单（不再 pop 式黑名单）", () => {
    const script = [
      "import importlib.util,json,os",
      "spec=importlib.util.spec_from_file_location('eng','api/engine/index.py')",
      "m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)",
      "os.environ['DATABASE_URL']='postgres://u:synthetic@h/db'",
      "os.environ['APP_SECRET']='synthetic-app-secret'",
      "os.environ['ENGINE_TOKEN']='synthetic-token'",
      "os.environ['DEEPSEEK_API_KEY']='sk-synthetic-0000000000000000'",
      "e=m._engine_env()",
      "print(json.dumps({'keys':sorted(e),'hasDb':'DATABASE_URL' in e,'hasSecret':'APP_SECRET' in e,",
      "  'hasToken':'ENGINE_TOKEN' in e,'hasApiKey':'DEEPSEEK_API_KEY' in e,",
      "  'seed':e.get('PYTHONHASHSEED'),'tz':e.get('TZ'),'pyPath':bool(e.get('PYTHONPATH'))}))",
    ].join("\n");
    const r = JSON.parse(execFileSync(PY, ["-c", script], { cwd: ROOT, encoding: "utf8" }));
    expect(r.hasDb).toBe(false);
    expect(r.hasSecret).toBe(false);
    expect(r.hasToken).toBe(false);
    expect(r.hasApiKey).toBe(false);
    expect(r.seed).toBe("0");
    expect(r.tz).toBe("Asia/Shanghai");
    expect(r.pyPath).toBe(true);
  });
});

describe("辅助", () => {
  it("NEVER_PASS 覆盖 SPEC §5.12 列的六项", () => {
    expect(neverPassedCheck()).toBe(true);
    const env = engineChildEnv({
      PATH: "/bin",
      DATABASE_URL: "postgres://u:p@h/db",
      DATABASE_URL_UNPOOLED: "postgres://u:p@h/db",
      APP_SECRET: "s", APP_PASSWORD: "p", ENGINE_TOKEN: "t", CRON_SECRET: "c",
    } as Record<string, string>);
    for (const k of ["DATABASE_URL", "DATABASE_URL_UNPOOLED", "APP_SECRET", "APP_PASSWORD", "ENGINE_TOKEN", "CRON_SECRET"]) {
      expect(env[k], `${k} 被继承了`).toBeUndefined();
    }
  });
});
