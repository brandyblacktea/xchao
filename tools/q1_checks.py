#!/usr/bin/env python3
"""Q1 检查（不调模型）：期约账 qi（游戏时日承诺）。无 qi 键=不导入、旧命令不变；add/list/done/extend/set；
--due 解析（N旬/N月/N年/嘉靖日期；拒真实日期）；一 tick 多旬内逐旬：将到期→逾期→（qi_grace 个 tick 后）呈御前（待圣裁）；
收件箱：主人 wake、抄送司礼监、走上限/去重；_旬摘 带 期C。"""
import os, sys, json, glob
os.environ.setdefault("XCHAO_TEST_BASE", "/workspace/xchao-sim-testbase/20261023-live-R1")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from z_common import *
NOPI = {"XCHAO_PI": "/bin/false"}
def T(d, *a, now=None): return cli(d, *a, env=dict(NOPI, **({"XCHAO_NOW": now} if now else {})))
def inbox(d, who): return "\n".join(open(f, encoding="utf-8").read() for f in glob.glob(os.path.join(d, "inbox", who + "*")))
# 0 惰性：无 qi 键，tick 不导入 qi，存档无 qi
d = mk("q1-"); T(d, "tick", "--slot", "2026-10-25", now="2026-10-25T19:00:00")
chk("qi" not in W(d) and not os.path.exists(os.path.join(d, "__pycache__", "qi.cpython-%d%d.pyc" % sys.version_info[:2])), "无 qi 键：不导入 qi、存档不添键")
rc, out, _ = T(d, "qi", "list"); chk(rc == 0 and "无" in out and "qi" not in W(d), "qi list 只读、空账")
# 1 add 校验
t = W(d)["turn"]
chk(T(d, "qi", "add", "--who", "苏婉诗", "--what", "皇庄清点资产册", "--due", "2旬")[0] != 0, "add 无 --by 拒")
chk(T(d, "qi", "add", "--who", "苏婉诗", "--what", "x", "--due", "10/25", "--by", "试")[0] != 0, "真实日期 10/25 拒")
chk(T(d, "qi", "add", "--who", "苏婉诗", "--what", "x", "--due", "25号", "--by", "试")[0] != 0, "真实日期 25号 拒")
chk(T(d, "qi", "add", "--who", "张三", "--what", "x", "--due", "2旬", "--by", "试")[0] != 0, "不在名册拒")
chk(T(d, "qi", "add", "--who", "苏婉诗", "--what", "x", "--due", "嘉靖元年正月上旬", "--by", "试")[0] != 0, "已过的游戏日期拒")
rc, out, _ = T(d, "qi", "add", "--who", "苏婉诗", "--what", "皇庄清点资产册", "--due", "2旬", "--refs", "mu_rent,Q01", "--by", "董事会决议 试")
w = W(d); it = w["qi"]["items"][0]; chk(rc == 0 and it["id"] == "C01" and it["due"] == t + 1 and it["refs"] == ["mu_rent", "Q01"], "add 2旬 → C01，限=本旬+1")
import importlib.util; sp = importlib.util.spec_from_file_location("simx", os.path.join(d, "sim.py")); sim = importlib.util.module_from_spec(sp); sp.loader.exec_module(sim)
ds = sim.date_of(t + 6)[0]
rc, out, _ = T(d, "qi", "add", "--who", "刘飞燕", "--what", "皇庄清单", "--due", ds, "--by", "试"); chk(rc == 0 and W(d)["qi"]["items"][1]["due"] == t + 6, "add 绝对游戏日期 %s" % ds)
T(d, "qi", "add", "--who", "林知夏", "--what", "置产清单", "--due", "1月", "--by", "试"); chk(W(d)["qi"]["items"][2]["due"] == t + 2, "1月=3旬")
chk("期约" in open(os.path.join(d, "log.md"), encoding="utf-8").read().splitlines()[-1], "add 记起居注")
# 2 daily：逐旬 将到期 → 逾期 → 呈御前
rc, out, _ = T(d, "tick", "--slot", "2026-10-26", now="2026-10-26T19:00:00")
r = W(d)["qi"]["items"][0]; chk(r["nt"] == t and r["od"] is None, "C01 首个 tick：将到期（daily 预告 1 旬）")
chk("期C01" in inbox(d, "苏婉诗") and "期·C01·期到" in inbox(d, "苏婉诗"), "将到期入主人收件箱")
chk("期C01" in inbox(d, "魏芷凝"), "抄送司礼监（魏芷凝）")
rc, out, _ = T(d, "tick", "--slot", "2026-10-27", now="2026-10-27T19:00:00")
r = W(d)["qi"]["items"][0]; chk(r["od"] == t + 1 and "逾期" in out, "过限未交：逾期，入旬报")
dg = open(glob.glob(os.path.join(d, "inbox", "_旬摘*"))[0], encoding="utf-8").read() if glob.glob(os.path.join(d, "inbox", "_旬摘*")) else ""
chk("期C01" in dg and "逾期" in dg, "_旬摘 带 期C01 逾期")
rc, out, _ = T(d, "tick", "--slot", "2026-10-28", now="2026-10-28T19:00:00")
w = W(d); r = w["qi"]["items"][0]; ev = next((e for e in w["active"] if e.get("src") == "qi"), None)
chk(r["ev"] and ev and ev["who"] == "皇上" and ev["k"] == "decide" and ev["id"] == r["ev"], "逾期满 qi_grace=1 tick：呈御前，立待圣裁 %s" % r["ev"])
chk(any(r["ev"] in x for x in sim.pending(w)) or len(sim.pending(w)) == 2, "待圣裁列出（pending 截前 2）")
# 3 done/extend
chk(T(d, "qi", "done", "C01", "--who", "林知夏", "--text", "x")[0] != 0, "非主人不得交")
rc, out, _ = T(d, "qi", "done", "C01", "--who", "苏婉诗", "--text", "资产册已呈")
w = W(d); r = w["qi"]["items"][0]; chk(rc == 0 and r["st"] == "交" and r["done"]["late"] and not any(e.get("src") == "qi" and e.get("qi") == "C01" for e in w["active"]), "done：逾期交，撤待圣裁")
chk(T(d, "qi", "extend", "C02", "--due", "3旬")[0] != 0, "extend 无 --by 拒")
rc, out, _ = T(d, "qi", "extend", "C02", "--due", "6旬", "--by", "圣裁 试"); r = W(d)["qi"]["items"][1]
chk(rc == 0 and r["ext"] == 1 and r["due"] == W(d)["turn"] + 5 and any(x["op"] == "extend" for x in W(d)["qi"]["log"]), "extend：改限、记 log")
rc, out, _ = T(d, "qi", "list", "--all"); chk("C01" in out and "已交" in out and "C02" in out, "qi list --all")
chk(T(d, "qi", "set", "qi_grace", "2", "--by", "试")[0] == 0 and W(d)["qi"]["cfg"]["qi_grace"] == 2, "qi set qi_grace")
# 4 三槽：一 tick 3 旬内逐旬结算
d = mk("q1-"); L = open(os.path.join(d, "log.md"), encoding="utf-8").read().replace("（据：圣谕", "（据：董事会决议")
open(os.path.join(d, "log.md"), "w", encoding="utf-8").write(L); T(d, "auto", "preset", "tri", "--by", "试")
T(d, "qi", "add", "--who", "刘飞燕", "--what", "皇庄清单", "--due", "2旬", "--by", "试"); t = W(d)["turn"]
rc, out, _ = T(d, "tick", "--slot", "2026-10-25@早", now="2026-10-25T07:30:00"); r = W(d)["qi"]["items"][0]
chk(r["nt"] == t and r["od"] == t + 1, "tri：一 tick 内第 1 旬将到期、第 2 旬逾期")
chk(r["ev"] is None, "tri：同 tick 不呈（grace=1 tick=3 旬）")
T(d, "tick", "--slot", "2026-10-25@12:00", now="2026-10-25T12:00:00"); r = W(d)["qi"]["items"][0]
chk(r["ev"] and "期C01" in inbox(d, "刘飞燕"), "tri：下一 tick 呈御前；主人收件")
woke = [json.loads(l) for l in open(os.path.join(d, "ticks.jsonl"))][-1].get("wake", [])
chk(len(woke) <= 2, "叫醒仍受 wake_per_tick=2 上限（%s）" % "、".join(woke))
print("Q1：" + ("通过" if OK[0] else "未通过")); sys.exit(0 if OK[0] else 1)
