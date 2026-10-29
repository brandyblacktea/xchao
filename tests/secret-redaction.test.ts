import { execSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { ambientSecrets, redactLog, scrubKnown, scrubShapes, MAX_LEN } from "@/lib/redact";

/**
 * 密钥日志与泄漏检查（SPEC §5.12「玩家 API key 不出现在日志与导出中」）。
 *
 * 这一组对应产品方 2026-10-29 的第 1 项要求：**查清日志来源和同步去向**，
 * 补上脱敏，并对外部 Harness 的日志配置单独核对。
 *
 * 查清的结论写在 `spec/密钥与日志.md`，这里把它变成可执行的闸：
 *
 * | 来源 | 去向 | 本文件的闸 |
 * |---|---|---|
 * | 应用 `console.error`（3 处） | Vercel 函数日志 | 必须全部经 `redactLog` |
 * | 引擎子进程 stdout/stderr | 响应体 + `event_log` | 经 `redactLog` 后才拼进错误串 |
 * | `pi_run.py` 的 `pi_logs/*.jsonl` | **仓库**（104 个文件、163 MB） | 形态扫描 + 忽略规则 |
 *
 * 为什么不只测 `redactLog` 这个函数：函数对了、调用点漏一处，等于没做。
 * 所以要既测函数，也**扫源码确认没有绕开它的写法**。
 */

describe("redactLog：已知值抹除", () => {
  it("整串替换", () => {
    const key = "sk-abcdefghijklmnopqrstuvwxyz012345";
    expect(scrubKnown(`key is ${key}`, [key])).not.toContain(key);
  });

  it("只回显末四位也要抹掉（服务商 401 常这么写）", () => {
    const key = "sk-proj-ZZZZbbbbCCCCddddEEEE1234";
    const text = `Incorrect API key provided: ${key.slice(0, 8)}...${key.slice(-4)}`;
    const out = scrubKnown(text, [key]);
    expect(out).not.toContain(key.slice(-4));
  });

  it("空值/短值不误伤正文", () => {
    expect(scrubKnown("正常一句话，没有密钥", [null, undefined, "", "ab"])).toBe("正常一句话，没有密钥");
  });

  it("多个凭证一次抹净（主 key 与备用 key 同现）", () => {
    const a = "sk-aaaaaaaaaaaaaaaaaaaa1111";
    const b = "sk-bbbbbbbbbbbbbbbbbbbb2222";
    const out = scrubKnown(`primary=${a} fallback=${b}`, [a, b]);
    expect(out).not.toContain(a);
    expect(out).not.toContain(b);
  });
});

describe("redactLog：按形状识别（不知道具体值也挡得住）", () => {
  const cases: [string, string][] = [
    ["OpenAI 形状", "Incorrect API key provided: sk-abcdefghijklmnop1234567890"],
    ["Anthropic 形状", "auth failed for sk-ant-api03-abcdefghijklmnopqrstuvwx"],
    ["xAI 形状", "bad key xai-abcdefghijklmnopqrstuvwx1234"],
    ["Google 形状", "API key not valid: AIzaSyA1234567890abcdefghijklmnopqrstu"],
    ["GitHub token", "using ghp_abcdefghijklmnopqrstuvwxyz0123456789"],
    ["AWS key id", "access key AKIAIOSFODNN7EXAMPLE rejected"],
    ["Bearer 头", "authorization: Bearer abcdefghijklmnopqrstuvwxyz123456"],
    ["JWT", "cookie eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop"],
  ];

  for (const [name, text] of cases) {
    it(name, () => {
      const out = redactLog(text);
      // 抹掉的形态必须不再出现原来的凭证主体
      expect(out).toContain("***");
      expect(out).not.toMatch(/sk-[A-Za-z0-9_-]{16,}|xai-[A-Za-z0-9]{16,}|AIza[A-Za-z0-9_-]{30,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._~+/=-]{8,}/);
    });
  }

  it("连接串只抹口令，保留主机与库名（否则日志没用了）", () => {
    const out = redactLog("连接失败 postgres://xchao:s3cr3t-pass@127.0.0.1:5432/xchao_check 超时");
    expect(out).not.toContain("s3cr3t-pass");
    expect(out).toContain("127.0.0.1:5432/xchao_check");
    expect(out).toContain("postgres://xchao:");
  });

  it("文档里的占位符不抹（否则看不出是真凭证还是样例）", () => {
    const out = redactLog("把 sk-… 换成你自己的 key，或参考 <your-key>");
    expect(out).toContain("sk-…");
    expect(out).toContain("<your-key>");
  });
});

describe("redactLog：入口形态与长度", () => {
  it("Error 只取 name + message（不带堆栈）", () => {
    const err = new Error("boom sk-abcdefghijklmnop1234567890");
    expect(redactLog(err)).toBe("Error: boom ***");
  });

  it("任意对象走 JSON，且同样脱敏", () => {
    const out = redactLog({ db: "postgres://u:p4ssw0rd@h/db", note: "ok" });
    expect(out).not.toContain("p4ssw0rd");
    expect(out).toContain("ok");
  });

  it("超长输入裁剪到上限（日志不是数据通道）", () => {
    const out = redactLog("x".repeat(5000));
    expect(out.length).toBe(MAX_LEN);
  });

  it("循环引用不抛（日志代码自己不能成为故障源）", () => {
    const a: Record<string, unknown> = { name: "循环" };
    a.self = a;
    expect(() => redactLog(a)).not.toThrow();
  });
});

describe("ambientSecrets：把进程持有的凭证都取出来兜底", () => {
  it("含连接串口令那一段（整串替换挡不住「只打口令」的情形）", () => {
    const prev = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "postgres://u:only-the-password@127.0.0.1:5432/db";
    try {
      const secrets = ambientSecrets();
      expect(secrets).toContain("postgres://u:only-the-password@127.0.0.1:5432/db");
      expect(secrets).toContain("only-the-password");
      // 于是「只打印口令」的那条路也被挡住
      expect(redactLog("pwd=only-the-password", secrets)).not.toContain("only-the-password");
    } finally {
      if (prev === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prev;
    }
  });
});

describe("调用点：应用代码里不许绕开脱敏写日志", () => {
  /** 递归收集 src/ 下的 .ts/.tsx。 */
  function walk(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, out);
      else if (/\.tsx?$/.test(entry.name)) out.push(full);
    }
    return out;
  }

  const files = walk(path.join(process.cwd(), "src"));

  it("每个 console.* 调用的实参里都有 redactLog", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const src = readFileSync(file, "utf8");
      const lines = src.split("\n");
      lines.forEach((line, i) => {
        if (!/\bconsole\.(log|error|warn|info|debug)\s*\(/.test(line)) return;
        // 允许续行：把这条调用之后 4 行也并进来一起看
        const chunk = lines.slice(i, i + 5).join("\n");
        if (!chunk.includes("redactLog")) {
          offenders.push(`${path.relative(process.cwd(), file)}:${i + 1}`);
        }
      });
    }
    expect(offenders, `这些 console 调用没走 redactLog：${offenders.join("、")}`).toEqual([]);
  });

  it("脱敏模块本身不被绕过（没有别处再写一份 redact）", () => {
    const dupes: string[] = [];
    for (const file of files) {
      if (file.endsWith(path.join("src", "lib", "redact.ts"))) continue;
      const src = readFileSync(file, "utf8");
      // 自己实现「split(secret).join("***")」这类替换的，就是第二份实现
      if (/\.split\([^)]*\)\.join\(\s*"\*\*\*"\s*\)/.test(src)) {
        dupes.push(path.relative(process.cwd(), file));
      }
    }
    expect(dupes, `这些文件又写了一份脱敏：${dupes.join("、")}`).toEqual([]);
  });
});

describe("Harness 日志：形态扫描与忽略规则", () => {
  const ROOT = process.cwd();

  /** 递归收集可能被 Git 跟踪的文本日志（跳过依赖与构建产物）。 */
  function logFiles(): string[] {
    const out: string[] = [];
    const skip = new Set(["node_modules", ".next", ".git", "__pycache__", "_golden", "_regress"]);
    const walk = (dir: string): void => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (skip.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(jsonl|log|err|txt)$/.test(entry.name)) out.push(full);
      }
    };
    walk(path.join(ROOT, "pi_logs"));
    walk(path.join(ROOT, "pi_tasks"));
    return out;
  }

  it("Harness 日志里没有凭证形态的串", () => {
    const bad: string[] = [];
    const rx = /\bsk-[A-Za-z0-9_-]{16,}|\bxai-[A-Za-z0-9]{16,}|\bAIza[A-Za-z0-9_-]{30,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bAKIA[0-9A-Z]{16}\b|\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/;
    for (const file of logFiles()) {
      if (statSync(file).size > 40_000_000) continue; // 单个超大日志跳过，另行人工看
      const text = readFileSync(file, "utf8");
      if (rx.test(text)) bad.push(path.relative(ROOT, file));
    }
    expect(bad, `这些 Harness 日志含凭证形态：${bad.slice(0, 5).join("、")}`).toEqual([]);
  });

  it("Harness 日志不被 Git 跟踪（产物不是源码，且体量大、含对话全文）", () => {
    let tracked: string[] = [];
    try {
      tracked = execSync("git ls-files pi_logs pi_usage.jsonl", { cwd: ROOT, encoding: "utf8" })
        .split("\n")
        .filter(Boolean);
    } catch {
      tracked = [];
    }
    expect(tracked, `这些 Harness 运行产物被跟踪了：${tracked.slice(0, 5).join("、")}`).toEqual([]);
  });

  it("忽略规则确实挡住了它们（防止有人把 .gitignore 那条删了）", () => {
    // git check-ignore 对「已被跟踪」的文件也返回 0，所以先确认未跟踪再查忽略规则
    const out = execSync("git check-ignore -v pi_logs/x.jsonl pi_usage.jsonl", { cwd: ROOT, encoding: "utf8" });
    expect(out).toContain("pi_logs/");
    expect(out).toContain("pi_usage.jsonl");
  });
});

describe("跨语言对拍：pi_run.py 的脱敏与 TS 同口径", () => {
  /**
   * `tools/pi_run.py` 里有第二份脱敏实现（Python 侧不 import TS）。
   * 两份实现必然有漂的风险，所以这里**用同一批用例同时喂两边**，
   * 比较「是否抹掉」与「抹成什么样」。
   *
   * 取 Python 侧的 `scrub()`：把文件切到「主流程」标记之前执行，
   * 这样不会真的去调模型。
   */
  function pythonScrub(samples: string[]): string[] {
    // 用临时脚本文件 + stdin 传输入：`python3 -c` 里塞多行会被 shell 转义弄坏，
    // 而脚本本身要读 stdin 拿样本，两者不能共用同一个 fd。
    const script = [
      "import json, sys",
      `src = open(${JSON.stringify(path.join(process.cwd(), "tools", "pi_run.py"))}, encoding="utf-8").read()`,
      "ns = {}",
      'exec(compile(src.split("# ---------------- 主流程 ----------------")[0], "pi_run", "exec"), ns)',
      "scrub = ns['scrub']",
      "print(json.dumps([scrub(s) for s in json.loads(sys.stdin.read())], ensure_ascii=False))",
    ].join("\n");
    const file = path.join(mkdtempSync(path.join(tmpdir(), "xchao-scrub-")), "probe.py");
    writeFileSync(file, script, "utf8");
    const out = execSync(`python3 ${JSON.stringify(file)}`, {
      input: JSON.stringify(samples),
      encoding: "utf8",
    });
    return JSON.parse(out) as string[];
  }

  const samples = [
    "key sk-abcdefghijklmnop1234567890 tail",
    "bad xai-abcdefghijklmnopqrstuvwx1234",
    "google AIzaSyA1234567890abcdefghijklmnopqrstu",
    "github ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "auth Bearer abcdefghijklmnopqrstuvwxyz123456",
    // 故意不用本机库里那个名字：本进程的 DATABASE_URL 是真凭证，会被两边一起抹掉，
    // 那样就分不清「抹对了」还是「串到别处去了」
    "db postgres://svc:hunter2pw@10.0.0.9:5432/ledger_dev",
    "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop",
    "正常一句话，没有凭证",
  ];

  it("两边都抹掉了凭证主体，且保留连接串主机", () => {
    const py = pythonScrub(samples);
    samples.forEach((sample, i) => {
      // TS 侧也带上环境里的已知凭证，与 Python 侧口径一致（两边都会先抹已知值）
      const ts = redactLog(sample, ambientSecrets());
      const fromPy = py[i]!;
      // 共同的硬要求：原凭证主体不许残留
      expect(fromPy).not.toMatch(/sk-[A-Za-z0-9_-]{16,}|xai-[A-Za-z0-9]{16,}|AIza[A-Za-z0-9_-]{30,}|gh[pousr]_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._~+/=-]{8,}/);
      expect(ts).not.toMatch(/sk-[A-Za-z0-9_-]{16,}|xai-[A-Za-z0-9]{16,}|AIza[A-Za-z0-9_-]{30,}|gh[pousr]_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._~+/=-]{8,}/);
    });
    // 连接串：两边都必须保住主机与库名（否则日志没用了）
    const dbSample = samples[5]!;
    expect(pythonScrub([dbSample])[0]).toContain("10.0.0.9:5432/ledger_dev");
    expect(redactLog(dbSample, ambientSecrets())).toContain("10.0.0.9:5432/ledger_dev");
    // 无凭证的句子两边都不动
    expect(pythonScrub([samples[7]!])[0]).toBe(samples[7]);
    expect(redactLog(samples[7]!)).toBe(samples[7]);
  });
});
