"""A4 play 衔接：准/驳上奏本地办（不调模型）、与廷议并存时各归其主、收回成命只撤旨意不撤空旬。"""
import os, sys, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from z_common import *
import o1_checks_data as X
NOPI = {"XCHAO_PI": "/bin/false"}
def T(d, *a): return cli(d, *a, env=NOPI)
def present(d, who, text, plan=None):
    rc, out, _ = T(d, "zou", "--who", who, "--text", text, *(["--plan", plan] if plan else [])); z = J(out)["上奏"]
    T(d, "piao", z, "--who", "沈清漪", "--text", "拟准"); T(d, "pihong", z, "--who", "魏芷凝", "--text", "照拟"); return z
d = mk("a4-"); T(d, "auto", "on", "--by", "x")
z = present(d, "秦惊鸿", "请拨银十万两补宣府烽堠", "act --type 拨款 --target E04 --amount 10 --actor 秦惊鸿")
t0 = W(d)["turn"]; rc, out, _ = T(d, "play", "准奏"); lines = out.strip().splitlines()
chk(rc == 0 and W(d)["turn"] == t0 + 1 and lines[-1].startswith("唤醒谁:") and "秦惊鸿" in lines[-1] and lines[0].startswith("【"), "play「准奏」（唯一一件待圣裁之奏）→ 本地准奏、写旬报、唤醒原奏人")
z2 = present(d, "顾惜珠", "请减北直隶杂派")
rc, out, _ = T(d, "play", "驳"); chk(rc == 0 and not any(e["id"] == z2 for e in W(d)["active"]), "play「驳」→ 本地驳奏、不推进")
rc, out, _ = T(d, "open", "--plan", json.dumps(X.EX["迁都"], ensure_ascii=False), "--note", "迁都南京"); tid = J(out)["主项"][0] if J(out).get("主项") else None
z3 = present(d, "顾惜珠", "请清丈浙江田亩")
rc, out, _ = T(d, "play", "准迁都南京"); w = W(d)
chk(rc == 0 and any(e["id"] == z3 for e in w["active"]) and not any(e.get("src") == "open" and e.get("k") == "decide" for e in w["active"]), "廷议与上奏并存：「准迁都南京」归廷议，上奏不动")
rc, out, _ = T(d, "play", "准 %s" % z3); chk(rc == 0 and not any(e["id"] == z3 for e in W(d)["active"]), "「准 %s」按编号归上奏" % z3)
t0 = W(d)["turn"]; rc, out, _ = T(d, "play", "收回成命"); chk(rc == 0 and W(d)["turn"] in (t0, t0 - 1), "最近一步是旨意（准奏）：收回成命照常 undo")
T(d, "tick", "--slot", "2026-12-01"); h = H(d); rc, out, _ = T(d, "play", "收回成命"); chk(rc == 3 and H(d) == h and "空旬不可收回" in out, "最近一步是空旬：收回成命 → 3「天时已过，空旬不可收回」")
print("A4 检查：" + ("通过" if OK[0] else "失败"))
