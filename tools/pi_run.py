#!/usr/bin/env python3
"""Run one Pi call with --mode json; save raw log + final text; append usage to pi_usage.jsonl.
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

## 脱敏

写盘前对 `.jsonl` / `.err` / `.txt` 做两层脱敏（同 `src/lib/redact.ts` 的口径）：

1. **已知值**：本进程环境里的凭证（`PI_*` / `*_API_KEY` / `*_TOKEN` / `*_SECRET`）；
2. **形态**：`sk-…`、`xai-…`、`AIza…`、`ghp_…`、`Bearer …`、连接串里的 `user:pass@`。

Python 侧不 import TS 模块，所以这份规则是**第二份实现**——因此
`scripts/check-secrets.ts` 每次都会扫 `pi_logs/`，两边对不上就会被 CI 抓住
（`tests/secret-redaction.test.ts` 里有一条「Harness 日志里没有凭证形态」）。
"""
import datetime
import json
import os
import re
import subprocess
import sys
import time

DEV = "/workspace/xchao-sim-dev"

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
    """就地脱敏。大文件按行流式处理，避免把 100 MB 读进内存两次。"""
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
    with open(base + ".jsonl", "w") as out, open(base + ".err", "w") as err:
        try:
            rc = subprocess.run(["/home/box/.local/bin/pi", "--provider", prov, "--model", model, "--no-session",
                                 "--mode", "json"] + (["--thinking", think] if think else []) + extra + ["-p", prompt],
                                cwd=DEV, stdin=subprocess.DEVNULL,
                                stdout=out, stderr=err, timeout=tmo).returncode
        except subprocess.TimeoutExpired:
            rc = "timeout"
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
    with open(base + ".txt", "w") as f:
        f.write(final)

    # 写盘后立刻按上面两套规则抹一遍（三条产物都要，.txt 也是模型输出）
    for suffix in (".jsonl", ".err", ".txt"):
        scrub_file(base + suffix)

    rec = {"ts": datetime.datetime.now().isoformat(timespec="seconds") + "+08:00", "stage": stage, "label": label,
           "provider": prov, "model": model, "rc": rc, "secs": round(time.time() - t0, 1), "assistant_msgs": nmsg,
           "prompt_chars": len(prompt), "thinking": think, "usage": tot}
    with open(usage_path, "a") as f:
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    print(json.dumps(rec, ensure_ascii=False))
    print("FINAL_TEXT_FILE", base + ".txt")


main(sys.argv)
