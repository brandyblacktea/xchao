"""A2 路由（按衙门找人、名册变动跟着走）、分级与升级阈值（参数）、去重、叫醒上限与顺延、收件箱/inbox 命令/旬摘/undo 作废。"""
import os, sys, json, copy
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from z_common import *
d = mk("a2-"); cli(d, "auto", "on", "--by", "x"); sys.path.insert(0, d)
import sim, auto
st = sim.Store(os.path.join(d, "world.json")); W0 = st.load()
def R(w, res, t=None): return auto.route(sim, w, auto.extract(sim, w, res), w["turn"] if t is None else t)
def ev(name, **k): return {"随机事件": dict({"d100": 1, "事件": name}, **k), "必发": [], "注": []}
w = copy.deepcopy(W0); w["prov"]["北直隶"]["min"] = 50
r = R(w, ev("水旱蝗灾", 省="北直隶", 后果="北直隶粮−30%")); chk(r and r[0]["to"] == "顾惜珠" and r[0]["lvl"] == 1 and r[0]["wake"] and r[0]["cc"] == ["魏芷凝"], "灾→户部（顾惜珠）1 级、叫醒、抄送司礼监")
w = copy.deepcopy(W0); w["prov"]["北直隶"]["min"] = 35
r = R(w, ev("水旱蝗灾", 省="北直隶", 后果="")); chk(r[0]["lvl"] == 2 and "沈清漪" in r[0]["co"], "省民心 35<40 → 升会商，协办内阁（沈清漪）")
w["auto"]["cfg"]["zai_up_min"] = 30; r = R(w, ev("水旱蝗灾", 省="北直隶", 后果=""), t=50); chk(r[0]["lvl"] == 1, "阈值 zai_up_min 改 30 → 不升（阈值是参数）")
w = copy.deepcopy(W0); w["dang"] = 85
r = R(w, ev("党争弹章", 被劾="秦惊鸿", 后果="")); chk(r[0]["lvl"] == 2 and r[0]["to"] == "沈清漪" and "温若兰" in r[0]["co"], "党争 85≥80 → 会商：内阁主办、都察院协办")
w = copy.deepcopy(W0); w["dang"] = 60; r = R(w, ev("党争弹章", 被劾="秦惊鸿", 后果="")); chk(r[0]["lvl"] == 0 and r[0]["to"] == "秦惊鸿" and not r[0]["wake"], "党争 60：被劾者本人、只记录")
w = copy.deepcopy(W0); e = sim.new_ev(w, t="北直隶民变", who="兵部", k="rebel", s=75, due=0, p=0)
r = R(w, {"随机事件": {"d100": 99, "事件": "无事"}, "必发": ["民心崩坏，北直隶民变 %s(d20=3)" % e["id"]], "注": []}); chk(r[0]["lvl"] == 3 and r[0]["to"] == "秦惊鸿", "民变势 75≥70 → 3 级上奏，兵部（秦惊鸿）")
w = copy.deepcopy(W0); r = R(w, {"随机事件": {"d100": 99, "事件": "无事"}, "必发": ["太仓亏空拖欠军饷：宣大民心−5"], "注": []}); chk(r[0]["kind"] == "欠饷" and r[0]["lvl"] == 3 and set(r[0]["co"]) >= {"秦惊鸿", "沈清漪"}, "太仓亏空 → 户部 3 级，兵部/内阁协办")
# 去重
w = copy.deepcopy(W0); a1 = R(w, ev("北虏扰边", 后果=""), t=5); a2 = R(w, ev("北虏扰边", 后果=""), t=6); a3 = R(w, ev("北虏扰边", 后果=""), t=9)
chk(a1[0]["wake"] and not a2[0]["wake"] and a3[0]["wake"], "同事同级 3 旬内只叫一次（第 6 旬不叫、第 9 旬再叫）")
# 名册变动：顾惜珠 → 张居正（新人无 bot：只记录、抄送司礼监）
d2 = mk("a2b-"); cli(d2, "auto", "on", "--by", "x"); cli(d2, "roster", "replace", "顾惜珠", "张居正", "--by", "测试")
w2 = json.load(open(os.path.join(d2, "world.json"), encoding="utf-8")); w2["prov"]["北直隶"]["min"] = 50
r = R(w2, ev("水旱蝗灾", 省="北直隶", 后果="")); chk(r[0]["to"] == "张居正" and r[0].get("无bot") and not r[0]["wake"] and r[0]["cc"] == ["魏芷凝"], "接任者张居正（无 bot）：只记录、抄送司礼监")
w2["auto"]["cfg"]["bots_extra"] = ["张居正"]; r = R(w2, ev("水旱蝗灾", 省="北直隶", 后果=""), t=40); chk(r[0]["wake"], "bots_extra 列入张居正 → 照叫")
e = sim.new_ev(w2, t="河工", who="顾惜珠", k="project", due=-1, p=10, r=5)
r = R(w2, {"随机事件": {"d100": 99, "事件": "无事"}, "必发": [], "注": ["%s 河工 逾期" % e["id"]]}); chk(r[0]["to"] == "张居正", "去职者顾惜珠名下的逾期事项 → 同职接任者张居正")
# 叫醒上限与顺延
w = copy.deepcopy(W0); c = [(n, 1, "x%d" % i, "灾") for i, n in enumerate(["顾惜珠", "秦惊鸿", "陆璇玑", "温若兰", "萧寒烟", "顾惜珠"])]
k1, df = auto.pick_wakes(sim, w, c, "2026-10-22", 1); chk(len(k1) == 2 and len(df) == 3, "每旬 ≤2 人（同人合并），余 3 人顺延：%s" % k1)
k2, df2 = auto.pick_wakes(sim, w, [(x["to"], x["lvl"], x["id"], x["kind"]) for x in df], "2026-10-22", 1); chk(len(k2) == 1 and len(df2) == 2, "同日再一旬：每天 ≤3 人 → 只再叫 1 人")
k3, _ = auto.pick_wakes(sim, w, [(x["to"], x["lvl"], x["id"], x["kind"]) for x in df2], "2026-10-23", 1); chk(len(k3) == 2, "次日顺延者照叫")
k4, _ = auto.pick_wakes(sim, w, [("魏芷凝", 3, "y", "灾")], "2026-10-24", 1); chk(k4 == [], "魏芷凝不计、不叫（她本在 routine 里醒着）")
w["auto"]["cfg"]["wake_per_xun"] = 1; k5, _ = auto.pick_wakes(sim, w, c, "2026-10-25", 1); chk(len(k5) == 1, "上限是参数（wake_per_xun=1）")
# 路由表改动
rc, out, _ = cli(d, "auto", "route", "set", "灾", "--lead", "工部"); chk(rc == 3, "route set 不带 --by 拒")
rc, out, _ = cli(d, "auto", "route", "set", "灾", "--lead", "工部", "--lvl", "2", "--by", "圣裁 测试"); w = json.load(open(os.path.join(d, "world.json"), encoding="utf-8"))
r = R(w, ev("水旱蝗灾", 省="浙江", 后果="")); chk(rc == 0 and r[0]["to"] == "陆璇玑" and r[0]["lvl"] == 2 and "事件路由 灾" in open(os.path.join(d, "log.md"), encoding="utf-8").read(), "route set 灾 → 工部 2 级：生效、记 log")
rc, out, _ = cli(d, "auto", "route", "set", "灾", "--lead", "不存在衙门", "--by", "x"); chk(rc == 3, "找不到职掌 → 拒")
cli(d, "undo"); cli(d, "undo")
# ABM 阈值
w = copy.deepcopy(W0); w["soc"] = {"因": ["北直隶第3县粮价1.6倍", "浙江饿死减口150户"]}
kinds = [x["kind"] for x in R(w, {"随机事件": {"d100": 99, "事件": "无事"}, "必发": [], "注": []})]; chk(kinds == ["粮价", "饿死"] if w.get("abm") else True, "ABM 粮价 1.6≥1.5、饿死 150≥100 → 户部（%s）" % kinds)
w["auto"]["cfg"]["abm_price"] = 2.0; w["auto"]["seen"] = {}
kinds = [x["kind"] for x in R(w, {"随机事件": {"d100": 99, "事件": "无事"}, "必发": [], "注": []})]; chk("粮价" not in kinds, "abm_price=2.0 → 粮价 1.6 不报")
# 收件箱、inbox 命令、旬摘、undo 作废
d3 = mk("a2c-"); cli(d3, "auto", "on", "--by", "x"); n = 0
for k in range(40):
    cli(d3, "tick", "--slot", "2026-11-%02d" % (k % 28 + 1) if k < 28 else "2026-12-%02d" % (k - 27))
ib = os.path.join(d3, "inbox"); files = [f for f in os.listdir(ib) if f.endswith(".jsonl")]
chk(files and os.path.exists(os.path.join(ib, "_旬摘.md")) and len(open(os.path.join(ib, "_旬摘.md"), encoding="utf-8").read().splitlines()) <= 8, "40 旬后：收件箱 %d 人，旬摘 ≤8 行" % len(files))
who = files[0][:-6]; rc, out, _ = cli(d3, "inbox", "--who", who); chk(rc == 0 and 0 < len(out.strip().splitlines()) <= 8, "inbox --who %s：≤8 条" % who)
tot = len({json.loads(l).get("id") for l in open(os.path.join(ib, who + ".jsonl"), encoding="utf-8")} - {None}); pages = 0
while pages < 50:
    rc, out2, _ = cli(d3, "inbox", "--who", who, "--new"); pages += 1
    if "无新" in out2: break
chk(pages <= tot // 8 + 2, "--new 按页读未读（每页 ≤8，共 %d 条 %d 页），读完即「无新」" % (tot, pages - 1))
tk = W(d3)["turn"]; cli(d3, "undo", "--force")
vo = sum(1 for f in files for l in open(os.path.join(ib, f), encoding="utf-8") if '"void"' in l)
recs_last = sum(1 for f in files for l in open(os.path.join(ib, f), encoding="utf-8") if ('"t": %d,' % tk) in l)
chk(vo == recs_last, "undo --force 撤空旬：该旬收件追加 void（%d 条）" % vo)
print("A2 检查：" + ("通过" if OK[0] else "失败"))
