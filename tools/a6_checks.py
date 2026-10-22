"""A6 补：每旬上奏上限（zou_per_xun，初值 2，超出顺延到下一旬）、同类合并（zou_merge，初值 1）；两者 auto set --by 可改。"""
import os, sys, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from z_common import *
NOPI = {"XCHAO_PI": "/bin/false"}
def T(d, *a): return cli(d, *a, env=NOPI)
def Z(d): return [e for e in W(d)["active"] if e.get("src") == "zou"]
d = mk("a6-"); T(d, "auto", "on", "--by", "x"); C = W(d)["auto"]["cfg"]
chk(C["zou_per_xun"] == 2 and C["zou_merge"] == 1, "初值：每旬上奏 ≤2、同类合并开")
rc, o1, _ = T(d, "zou", "--who", "秦惊鸿", "--text", "臣谨奏：R3·民变·浙江 势大"); J1 = json.loads(o1)
rc, o2, _ = T(d, "zou", "--who", "顾惜珠", "--text", "臣亦奏：R3·民变·浙江 请赈"); J2 = json.loads(o2)
chk(J1["状态"] == "待票拟" and J2["上奏"] == J1["上奏"] and "并入" in J2["状态"] and len(Z(d)) == 1, "同类（民变）第二件并入第一件，只占 1 件")
e = Z(d)[0]; chk(e["kind"] == "民变" and len(e["merged"]) == 1 and "顾惜珠" in e["text"] and "并2" in e["t"], "合并件记明并入者与奏文：%s" % e["t"])
T(d, "zou", "--who", "秦惊鸿", "--text", "请增宣大兵饷", "--kind", "欠饷")
rc, o3, _ = T(d, "zou", "--who", "温若兰", "--text", "请复查马价银案"); J3 = json.loads(o3)
chk(rc == 0 and J3["上奏"] is None and "顺延" in J3["状态"] and len(Z(d)) == 2 and len(W(d)["auto"]["zq"]) == 1 and W(d)["turn"] == 0, "本旬已 2 件 → 第 3 件顺延，不推进")
rc, o4, _ = T(d, "zou", "--who", "沈清漪", "--text", "又请增饷", "--kind", "欠饷"); chk("并入" in json.loads(o4)["状态"] and len(Z(d)) == 2, "同类进待票拟者照并（不占额）")
T(d, "zou", "--who", "林婉清", "--text", "请复核吏治", "--kind", "吏治"); T(d, "zou", "--who", "萧寒烟", "--text", "吏治又一事", "--kind", "吏治")
q = W(d)["auto"]["zq"]; chk(len(q) == 2 and q[1]["kind"] == "吏治" and len(q[1].get("merged", [])) == 1, "顺延中的同类也合并")
T(d, "zou", "--who", "林婉清", "--text", "第四件", "--kind", "甲"); T(d, "zou", "--who", "林婉清", "--text", "第五件", "--kind", "乙")
rc, out, _ = T(d, "tick", "--slot", "2026-10-22"); w = W(d); z = Z(d)
new = [e for e in z if e.get("t0") == 1]
chk(rc == 0 and w["turn"] == 1 and len(new) == 2 and len(w["auto"]["zq"]) == 2, "下一旬放行 2 件（按先后），余 2 件再顺延")
chk(any("并2" in e["t"] for e in new if e.get("kind") == "吏治"), "顺延合并件放行时仍是一件")
chk(all(n <= 2 for n in w["auto"]["zn"].values()), "每旬新立从不超 2：%s" % w["auto"]["zn"])
rc, out, _ = T(d, "tick", "--slot", "2026-10-23"); chk(not W(d)["auto"]["zq"] and len(Z(d)) == 6, "再一旬放完")
# 参数可改
rc, out, _ = T(d, "auto", "set", "zou_per_xun", "5"); chk(rc != 0, "改参数须 --by")
rc, out, _ = T(d, "auto", "set", "zou_per_xun", "0", "--by", "t"); chk(rc == 3, "zou_per_xun 下限 1")
T(d, "auto", "set", "zou_per_xun", "5", "--by", "测试"); T(d, "auto", "set", "zou_merge", "0", "--by", "测试")
n0 = len(Z(d))
for k in range(3): T(d, "zou", "--who", "秦惊鸿", "--text", "R5·民变·宣大 第%d" % k)
chk(len(Z(d)) == n0 + 3, "zou_merge=0 不合并；zou_per_xun=5 时 3 件都新立")
log = open(os.path.join(d, "log.md"), encoding="utf-8").read(); chk("zou_per_xun" in log and "zou_merge" in log and "据：测试" in log, "改动入 log 带出处")
sh = json.loads(T(d, "auto", "show")[1]); chk(sh["参数"]["zou_per_xun"]["值"] == 5 and "上奏顺延" in sh, "auto show 列出新参数与上奏顺延")
# 有拟办命令的两件同类不合并（拟办不可混）
d2 = mk("a6b-"); T(d2, "auto", "on", "--by", "x")
p = "act --type 拨款 --target E04 --amount 5 --actor 陆璇玑"
T(d2, "zou", "--who", "陆璇玑", "--text", "续拨一", "--kind", "河工", "--plan", p); T(d2, "zou", "--who", "陆璇玑", "--text", "续拨二", "--kind", "河工", "--plan", p)
chk(len(Z(d2)) == 2, "两件都带拟办命令者不合并（各自准驳）")
# undo 复原顺延队列
T(d2, "zou", "--who", "林婉清", "--text", "三", "--kind", "丙"); chk(len(W(d2)["auto"]["zq"]) == 1, "第 3 件顺延")
# nobot_posts：某职掌的事只记录、抄送司礼监（皇上 11:48：言官）
import copy
d3 = mk("a6c-"); T(d3, "auto", "on", "--by", "x"); chk(W(d3)["auto"]["cfg"]["nobot_posts"] == [], "nobot_posts 初值空")
rc, out, _ = T(d3, "auto", "set", "nobot_posts", "言官", "--by", "测试 言官归司礼监抄送"); chk(rc == 0 and W(d3)["auto"]["cfg"]["nobot_posts"] == ["言官"], "auto set nobot_posts 言官 --by")
sys.path.insert(0, d3)
import sim, auto
w = W(d3)
r = auto.route(sim, w, auto.extract(sim, w, {"随机事件": {"d100": 1, "事件": "党争弹章", "被劾": "谢昭宁", "后果": ""}, "必发": [], "注": []}), 7)
r2 = auto.route(sim, w, auto.extract(sim, w, {"随机事件": {"d100": 1, "事件": "党争弹章", "被劾": "秦惊鸿", "后果": ""}, "必发": [], "注": []}), 7)
chk(r[0]["to"] == "谢昭宁" and r[0].get("无bot") and not r[0]["wake"] and r[0]["cc"] == ["魏芷凝"], "言官（谢昭宁）的事：只记录、抄送司礼监")
w0 = copy.deepcopy(w); w0["auto"]["cfg"]["nobot_posts"] = []; w0["dang"] = 85
r3 = auto.route(sim, w0, auto.extract(sim, w0, {"随机事件": {"d100": 1, "事件": "水旱蝗灾", "省": "浙江", "后果": ""}, "必发": [], "注": []}), 7)
chk(r3[0]["wake"] and not r3[0].get("无bot"), "其余职掌照常叫醒")
chk(not auto.has_bot(sim, w, "谢昭宁") and auto.has_bot(sim, w, "秦惊鸿"), "has_bot 依 nobot_posts")
print("A6 检查：" + ("通过" if OK[0] else "失败"))
