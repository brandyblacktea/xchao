#!/usr/bin/env python3
"""Run one Pi call with --mode json; save raw log + final text; append usage to pi_usage.jsonl.
usage: pi_run.py STAGE LABEL PROVIDER MODEL PROMPT_FILE [TIMEOUT_S]
Usage per call = sum over all assistant messages (multi-turn tool use)."""
import json, os, subprocess, sys, time, datetime
DEV = "/workspace/xchao-sim-dev"
stage, label, prov, model, pf = sys.argv[1:6]
tmo = int(sys.argv[6]) if len(sys.argv) > 6 else 900
prompt = open(pf, encoding="utf-8").read()
# 防重复：同阶段同标签已成功跑过则拒绝（FORCE=1 可强制）
if not os.environ.get("FORCE") and os.path.exists(os.path.join(DEV, "pi_usage.jsonl")):
    for l in open(os.path.join(DEV, "pi_usage.jsonl"), encoding="utf-8"):
        r = json.loads(l)
        if r.get("stage") == stage and r.get("label") == label and r.get("rc") == 0:
            sys.exit("已跑过 %s/%s，拒绝重复（FORCE=1 强制）" % (stage, label))
THINK = os.environ.get("PI_THINKING")
EXTRA = os.environ.get("PI_EXTRA", "").split()   # 如 --no-tools
ts = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
base = os.path.join(DEV, "pi_logs", "%s-%s-%s" % (ts, stage, label))
t0 = time.time(); rc = None
with open(base + ".jsonl", "w") as out, open(base + ".err", "w") as err:
    try:
        rc = subprocess.run(["/home/box/.local/bin/pi", "--provider", prov, "--model", model, "--no-session",
                             "--mode", "json"] + (["--thinking", THINK] if THINK else []) + EXTRA + ["-p", prompt], cwd=DEV, stdin=subprocess.DEVNULL,
                            stdout=out, stderr=err, timeout=tmo).returncode
    except subprocess.TimeoutExpired:
        rc = "timeout"
tot = {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0, "cost_total_usd": 0.0}
nmsg = 0; final = ""
for line in open(base + ".jsonl", errors="replace"):
    try: o = json.loads(line)
    except Exception: continue
    if o.get("type") == "message_end" and o["message"].get("role") == "assistant":
        u = o["message"].get("usage") or {}; nmsg += 1
        for k in ("input", "output", "cacheRead", "cacheWrite", "totalTokens"): tot[k] += u.get(k, 0) or 0
        tot["cost_total_usd"] += (u.get("cost") or {}).get("total", 0) or 0
        txt = "".join(c.get("text", "") for c in o["message"].get("content", []) if c.get("type") == "text")
        if txt.strip(): final = txt
open(base + ".txt", "w").write(final)
rec = {"ts": datetime.datetime.now().isoformat(timespec="seconds") + "+08:00", "stage": stage, "label": label,
       "provider": prov, "model": model, "rc": rc, "secs": round(time.time() - t0, 1), "assistant_msgs": nmsg,
       "prompt_chars": len(prompt), "thinking": THINK, "usage": tot}
with open(os.path.join(DEV, "pi_usage.jsonl"), "a") as f: f.write(json.dumps(rec, ensure_ascii=False) + "\n")
print(json.dumps(rec, ensure_ascii=False)); print("FINAL_TEXT_FILE", base + ".txt")
