#!/usr/bin/env python3
"""Run one Pi call with --mode json; save scrubbed log + final text; append usage to pi_usage.jsonl.
usage: pi_run.py STAGE LABEL PROVIDER MODEL PROMPT_FILE [TIMEOUT_S]

## 日志去向（产品方 2026-10-29 要求查清）

| 产物 | 路径 | 去向 |
|---|---|---|
| 原始事件流 | `pi_logs/<ts>-<stage>-<label>.jsonl` | **只在本机**，已 `.gitignore`（不再是仓库内容） |
| stderr | 同上 `.err` | 同上 |
| 模型终稿 | 同上 `.txt` | 同上 |
| 用量账 | `pi_usage.jsonl` | 同上（体量小，但含阶段名，一并按产物处理） |

这些是**运行产物**，不是源码：104 个文件、162 MB，里面是完整对话转录
（含工具输出、被读过的文件内容）。它们曾经被 `git add -A` 带进仓库，
现已 `git rm --cached` 移出，并在 `.gitignore` 里挡住。

## 脱敏的时点（复验 B4）

原先是「子进程 stdout/stderr 直连文件 → 退出后解析 → 再 `scrub_file`」。
那段窗口里盘上就是原文：进程被 OOM、被 SIGKILL、抛 `OSError` 都会跳过收尾清洗，
原文永久留下。事后改写挡不住同步器、备份或人工 `cat`。

现在是**写入前脱敏**：子进程的输出先喂给 `_ScrubWriter`，逐行 `scrub()` 之后才落盘；
`.txt` 同样先 `scrub` 再创建；`finally` 里再兜一遍（覆盖半行/异常路径），
异常时按原样保留**已脱敏**的产物，不保留原文。

两层规则（同 `src/lib/redact.ts` 的口径）：

1. **已知值**：本进程环境里的凭证（`PI_*` / `*_API_KEY` / `*_TOKEN` / `*_SECRET`）；
2. **形态**：`sk-…`、`xai-…`、`AIza…`、`ghp_…`、`Bearer …`、连接串里的 `user:pass@`。

Python 侧不 import TS 模块，所以这份规则是**第二份实现**——因此
`scripts/check-secrets.ts` 每次都会扫 `pi_logs/`，两边对不上就会被 CI 抓住
（`tests/secret-redaction.test.ts` 里有一条「Harness 日志里没有凭证形态」）。

**证据边界**：以上只保证**本机产物**不落原文，不证明外部 Harness / 宿主
（`pi` 自己有没有会话记录、有没有上传）也如此。外部去向另行核查，
不在此处声称「没有外传」。
"""
import datetime
import json
import os
import re
import subprocess
import sys
import threading
import time

DEV = "/workspace/xchao-sim-dev"
# `pi` 二进制。可用 PI_BIN 覆盖（测试与本地换装时用；正式跑仍指同一路径）。
PI_BIN = os.environ.get("PI_BIN", "/home/box/.local/bin/pi")

# ---------------- 脱敏（与 src/lib/redact.ts 同口径，双份实现由 CI 对拍） ----------------
_PATTERNS = [
    re.compile(r"\bsk-[A-Za-z0-9_-]{16,}"),
    re.compile(r"\bsk-ant-[A-Za-z0-9_-]{16,}"),
    re.compile(r"\bxai-[A-Za-z0-9]{16,}"),
    re.compile(r"\bAIza[A-Za-z0-9_-]{30,}"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"),
    re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]{8,}", re.I),
    re.compile(r"(\b(?:postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?)://[^:/@\s]+:)[^@\s]+(@)"),
]


def _known_secrets():
    """本进程环境里的凭证。名字像凭证就抹——不要求知道具体是哪家。"""
    out = []
    for k, v in os.environ.items():
        if not v or len(v) < 8:
            continue
        if re.search(r"(API_KEY|_TOKEN$|_SECRET$|PASSWORD$|DATABASE_URL)", k):
            out.append(v)
            m = re.match(r"^[a-z+]+://[^:/@]+:([^@]+)@", v, re.I)
            if m:
                out.append(m.group(1))
    return out


_SECRETS = _known_secrets()


def scrub(text):
    for s in _SECRETS:
        text = text.replace(s, "***")
        if len(s) >= 8:
            text = text.replace(s[-4:], "***")
    for rx in _PATTERNS:
        text = rx.sub(lambda m: (m.group(1) + "***" + m.group(2)) if m.groups() else "***", text)
    return text


def scrub_file(path):
    """把已存在的文件就地再抹一遍（兜底路径）。"""
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            raw = f.read()
    except OSError:
        return
    cleaned = scrub(raw)
    if cleaned != raw:
        with open(path, "w", encoding="utf-8") as f:
            f.write(cleaned)
        print("脱敏：%s（发现凭证形态，已抹）" % os.path.basename(path), file=sys.stderr)


class _ScrubWriter:
    """**写入前**脱敏的落盘器：`pi` 的输出逐块 `scrub()` 之后才落盘。

    为什么不能事后再洗：原实现把子进程 stdout 直接接到文件上，从第一块输出到收尾
    清洗之间，盘上就是原文。进程被 OOM / SIGKILL、或 `subprocess.run` 抛 `OSError`
    时根本走不到清洗那一步，原文永久留下（复验 B4）。

    为什么保留不落盘的尾部：一块数据末尾可能是半个凭证（`sk-abcd…` 被切成两半），
    先落盘就洗不干净了。所以只把「到最后一个换行为止」的前缀交给 `scrub()`，
    剩下的留在内存里等下一块；没有换行就整块留着。

    ## 超长无换行行：丢弃，不强行切块（审阅 B-1）

    原先攒到 `MAX_CARRY` 就 `cut = len(buf) - 1` 强行切一刀。**那是错的**：
    切点可能与凭证边界无关，凭证被切成两半后两边都识别不出来，落盘后拼回完整原文。
    「凭证可能在哪结束」在无界行里根本不可判定——`sk-` 后面可以跟任意长度，
    没有安全的切点。

    所以策略改成**有界丢弃**：一行（到换行为止）长到超过 `MAX_CARRY` 还没结束，
    说明它不是正常日志，而是被 `read` 进来的大文件/巨串。这时整行替换成一行
    `<省略：单行过长 N 字符，未落盘>` 并计数，**原文一个字节都不写**。
    丢弃是安全的（不泄漏），且是可见的（有计数、有占位行），不是静默跳过。

    这样既保住「运行期间盘上不出现原文」，也不靠收尾再洗。
    """

    #: 单行最多攒这么多；超过就整行丢弃（不切块）
    MAX_CARRY = 1 << 20

    def __init__(self, path):
        self.path = path
        self._fh = open(path, "w", encoding="utf-8", newline="")
        self._carry = ""
        self.hits = 0
        #: 被整行丢弃的超长行条数（写进用量账，便于发现「这里本该有日志」）
        self.dropped = 0
        #: 丢弃的字符总数
        self.dropped_chars = 0
        #: 当前是否正处在一行被丢弃的状态里（等它的换行）
        self._dropping = False

    def write(self, data):
        if isinstance(data, (bytes, bytearray)):
            data = bytes(data).decode("utf-8", "replace")
        buf = self._carry + data
        self._carry = ""
        while buf:
            if self._dropping:
                # 正在丢弃这一行：吃掉直到换行（含换行），丢弃状态结束
                nl = buf.find("\n")
                if nl < 0:
                    self.dropped_chars += len(buf)
                    return
                self.dropped_chars += nl
                buf = buf[nl + 1:]
                self._dropping = False
                continue

            nl = buf.find("\n")
            if nl >= 0:
                # 完整的一行：脱敏后写出
                line, buf = buf[: nl + 1], buf[nl + 1:]
                self._emit(line)
                continue

            # 没有换行：可能是一行还没结束
            if len(buf) > self.MAX_CARRY:
                # 超长无换行行 → 整行丢弃，一个字节都不落盘
                self.dropped += 1
                self.dropped_chars += len(buf)
                self._replace_long_line()
                self._dropping = True
                return
            self._carry = buf
            return

    def _replace_long_line(self):
        """用一行可见的占位替代被丢弃的超长行（不放任何原文片段）。"""
        self._fh.write("<省略：单行超过 %d 字符，整行未落盘（防止凭证被切块绕过脱敏）>\n" % self.MAX_CARRY)

    def _emit(self, text):
        cleaned = scrub(text)
        if cleaned != text:
            self.hits += 1
        self._fh.write(cleaned)

    def flush(self):
        self._fh.flush()

    def close(self):
        # 收尾：尾巴也要脱敏后才写出，然后清空（绝不把原文留在 carry 里）
        if self._dropping:
            # 超长行一直到结束都没换行：它已经被替换成占位行，尾巴直接丢
            self._dropping = False
        elif self._carry:
            # 末行没有换行：脱敏后写出（它没过 MAX_CARRY，是正常的一行）
            self._emit(self._carry)
            self._carry = ""
        self._fh.flush()
        self._fh.close()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()
        return False


def _drain(stream, writer):
    """把子进程的一路输出逐块喂给写入前脱敏器（在独立线程里跑）。"""
    try:
        while True:
            chunk = stream.read(65536)
            if not chunk:
                break
            writer.write(chunk)
    finally:
        try:
            stream.close()
        except Exception:  # noqa: BLE001
            pass


def _scrubbed_text_file(path, text):
    """先把内容脱敏，再创建/写入 `.txt`（不许先写原文）。"""
    with open(path, "w", encoding="utf-8") as f:
        f.write(scrub(text))


def _safe_cleanup(base, exc=None):
    """异常/中断收尾：兜底再抹一遍三条产物。

    这里**只做补抹**，不再依赖它当主防线——主防线是 `_ScrubWriter`。
    但半行、跨块残留、以及未来有人改回直连写法时，这一层仍然兜得住。
    """
    for suffix in (".jsonl", ".err", ".txt"):
        scrub_file(base + suffix)
    if exc is not None:
        print("运行异常（%s）：产物已按脱敏状态保留" % type(exc).__name__, file=sys.stderr)


# ---------------- 主流程 ----------------
def main(argv):
    if len(argv) < 6:
        sys.exit(__doc__)
    stage, label, prov, model, pf = argv[1:6]
    tmo = int(argv[6]) if len(argv) > 6 else 900
    prompt = open(pf, encoding="utf-8").read()
    # 防重复：同阶段同标签已成功跑过则拒绝（FORCE=1 可强制）
    usage_path = os.path.join(DEV, "pi_usage.jsonl")
    if not os.environ.get("FORCE") and os.path.exists(usage_path):
        for line in open(usage_path, encoding="utf-8"):
            r = json.loads(line)
            if r.get("stage") == stage and r.get("label") == label and r.get("rc") == 0:
                sys.exit("已跑过 %s/%s，拒绝重复（FORCE=1 强制）" % (stage, label))
    think = os.environ.get("PI_THINKING")
    extra = os.environ.get("PI_EXTRA", "").split()   # 如 --no-tools
    ts = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    # 日志目录按需建：新克隆的仓库里没有它（已 gitignore）
    os.makedirs(os.path.join(DEV, "pi_logs"), exist_ok=True)
    base = os.path.join(DEV, "pi_logs", "%s-%s-%s" % (ts, stage, label))
    t0 = time.time()
    rc = None

    # 三条产物从第一块字节起就是脱敏的：`.jsonl` / `.err` 用写入前脱敏的落盘器，
    # `.txt` 在 `_scrubbed_text_file` 里先抹再写。异常与中断都走 `_safe_cleanup`。
    out = _ScrubWriter(base + ".jsonl")
    err = _ScrubWriter(base + ".err")
    proc = None
    try:
        proc = subprocess.Popen(
            [PI_BIN, "--provider", prov, "--model", model, "--no-session",
             "--mode", "json"] + (["--thinking", think] if think else []) + extra + ["-p", prompt],
            cwd=DEV, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        # 两路都得同时读：只读一路时另一路的管道缓冲区写满会把子进程堵死。
        pumps = [
            threading.Thread(target=_drain, args=(proc.stdout, out), daemon=True),
            threading.Thread(target=_drain, args=(proc.stderr, err), daemon=True),
        ]
        for t in pumps:
            t.start()
        try:
            rc = proc.wait(timeout=tmo)
        except subprocess.TimeoutExpired:
            rc = "timeout"
            proc.kill()
            proc.wait()
        for t in pumps:
            t.join(timeout=10)
    except subprocess.TimeoutExpired:   # 兼容老路径（Popen.wait 之外不应触发）
        rc = "timeout"
    except BaseException as exc:        # noqa: BLE001  OSError / KeyboardInterrupt 也要收尾
        _safe_cleanup(base, exc)
        raise
    finally:
        out.close()
        err.close()
        if rc is None and proc is not None and proc.poll() is not None:
            rc = proc.returncode

    tot = {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0, "cost_total_usd": 0.0}
    nmsg = 0
    final = ""
    for line in open(base + ".jsonl", errors="replace"):
        try:
            o = json.loads(line)
        except Exception:
            continue
        if o.get("type") == "message_end" and o["message"].get("role") == "assistant":
            u = o["message"].get("usage") or {}
            nmsg += 1
            for k in ("input", "output", "cacheRead", "cacheWrite", "totalTokens"):
                tot[k] += u.get(k, 0) or 0
            tot["cost_total_usd"] += (u.get("cost") or {}).get("total", 0) or 0
            txt = "".join(c.get("text", "") for c in o["message"].get("content", []) if c.get("type") == "text")
            if txt.strip():
                final = txt
    # 终稿同样先脱敏再创建文件（`.txt` 是模型输出，也可能原样带回凭证）
    _scrubbed_text_file(base + ".txt", final)

    # 兜底：正常路径也再抹一遍（跨块残留、外部写进来的字节都兜住）
    _safe_cleanup(base)

    rec = {"ts": datetime.datetime.now().isoformat(timespec="seconds") + "+08:00", "stage": stage, "label": label,
           "provider": prov, "model": model, "rc": rc, "secs": round(time.time() - t0, 1), "assistant_msgs": nmsg,
           "prompt_chars": len(prompt), "thinking": think, "usage": tot}
    with open(usage_path, "a") as f:
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    print(json.dumps(rec, ensure_ascii=False))
    print("FINAL_TEXT_FILE", base + ".txt")


if __name__ == "__main__":
    main(sys.argv)
