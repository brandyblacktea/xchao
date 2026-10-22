"""Z0 人事动态化检查（正式存档拷贝 + 开发版；不调模型）。"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from z_common import *
d = mk("z0-"); h0 = H(d); log0 = open(os.path.join(d, "log.md"), encoding="utf-8").read()
rc, out, _ = cli(d, "roster", "list"); chk(rc == 0 and J(out)["来源"].startswith("ROSTER 常量") and H(d) == h0, "无 roster：list 读常量、不写档")
rc, out, _ = cli(d, "roster", "add", "张居正", "--post", "户部侍郎", "--fac", "内阁"); chk(rc == 3 and "--by" in out and H(d) == h0, "改名册不带 --by → 拒（rc=3、不写档）")
rc, out, _ = cli(d, "roster", "replace", "顾惜珠", "林知夏", "--by", "测试决议1"); w = W(d)
r = {x["name"]: x for x in w["roster"]}
chk(rc == 0 and "林知夏" in r and r["林知夏"]["post"] == "户部" and r["林知夏"]["fac"] == "neige" and "顾惜珠" not in r, "replace：新人继承原职（户部·内阁）")
chk(w["loy"].get("林知夏") == [65, 50] and "顾惜珠" not in w["loy"] and "顾惜珠" in w["roster_gone"], "replace：忠/好取 DEFAULT_LOY 65/50；旧人去职")
chk(w["turn"] == 0, "人事不推进回合")
lg = open(os.path.join(d, "log.md"), encoding="utf-8").read()
chk(lg.startswith(log0) and lg[len(log0):].count("\n") == 1 and "据：测试决议1" in lg[len(log0):], "log 只多一行且写明决议出处")
rc, out, _ = cli(d, "roster", "remove", "秦惊鸿", "--by", "测试决议2"); w = W(d); e4 = next(e for e in w["active"] if e["id"] == "E04")
chk(rc == 0 and e4["who"] == "陆璇玑", "remove：E04（秦惊鸿/陆璇玑）交给同办者 陆璇玑：%s" % e4["who"])
rc, out, _ = cli(d, "roster", "remove", "温若兰", "--by", "测试决议3"); w = W(d)
e1 = next(e for e in w["active"] if e["id"] == "E01")
chk(rc == 0 and e1["who"] == "皇上" and e1.get("vacant") == "温若兰", "remove：都察院无人可接 → E01 挂待圣裁（主办出缺）")
rc, st, _ = cli(d, "status"); chk("名册：朝廷" in st and "（皇上）" in st, "status 显示名册行与出缺事项")
rc, out, _ = cli(d, "roster", "add", "海瑞", "--post", "都察院", "--by", "测试决议4"); w = W(d)
chk(rc == 0 and {x["name"]: x for x in w["roster"]}["海瑞"]["fac"] == "duchayuan", "add：派系按同职务推得（都察院）")
rc, out, _ = cli(d, "act", "--type", "查案", "--target", "E01", "--actor", "海瑞"); r = J(out)
chk(rc == 0 and r["判定"]["修正"]["本派势力"] == 1, "新人主办：本派势力按名册派系（都察院 60 → +1）")
rc, out, _ = cli(d, "roster", "replace", "魏芷凝", "冯保", "--by", "测试决议5"); w = W(d)
chk(rc == 0 and w["loy"].get("冯保") == [65, 50], "换司礼监：冯保接任")
import importlib.util
spec = importlib.util.spec_from_file_location("simz0", os.path.join(d, "sim.py")); sim = importlib.util.module_from_spec(spec); sys.path.insert(0, d); spec.loader.exec_module(sim)
w = W(d); chk(sim.wei_name(w) == "冯保", "掣肘之人改为现任司礼监（冯保）")
w["fac"]["silijian"] = 40; dice = sim.Dice("x"); wz = sim.wei_check(w, dice, False); chk(wz["触发"] and "冯保掣肘" in dice.log[0], "司礼监势衰 → 冯保掣肘（骰名 %s）" % dice.log[0])
w2 = dict(w, roster=[x for x in w["roster"] if x["post"] != "司礼监"]); chk(sim.wei_check(w2, sim.Dice("x"), True) == {"触发": False, "DC": 0}, "司礼监出缺 → 无人掣肘")
w3 = W(d); sim.eff(w3, "loy:顾惜珠", -5); chk("顾惜珠" not in w3["loy"], "去职者不再记忠好（如 E03 告成扣沈清漪时，沈已去职则略过）")
pool = set()
for i in range(400):
    ww = W(d); dd = sim.Dice("ev%d" % i); ww["turn"] = i % 36; ev = sim.random_event(ww, dd, [])
    if ev.get("被劾"): pool.add(ev["被劾"])
chk(pool and not (pool & {"顾惜珠", "秦惊鸿", "温若兰", "魏芷凝"}) and pool & {"林知夏", "冯保", "海瑞"}, "党争弹劾只落在现任：%s" % sorted(pool)[:8])
# play：有名册 → 人事旨意本地办，不调模型（假 pi 一调即失败）
bad = {"XCHAO_PI": "/bin/false"}
rc, out, _ = cli(d, "play", "着张居正接任户部", env=bad); w = W(d); r = {x["name"]: x for x in w["roster"]}
chk(rc == 0 and "人事已办" in out and r.get("张居正", {}).get("post") == "户部" and "林知夏" not in r, "play「着张居正接任户部」→ 本地 roster replace（不调模型）：%s" % out.strip().splitlines()[0])
chk("圣旨：着张居正接任户部" in open(os.path.join(d, "log.md"), encoding="utf-8").read(), "决议出处记为圣旨原文")
rc2, out2, _ = cli(d, "play", "户部由海瑞接任", env=bad); r2 = {x["name"]: x for x in W(d)["roster"]}
chk(rc2 == 0 and "调任" in out2 and r2["海瑞"]["post"] == "户部" and "张居正" not in r2 and not any(x["post"] == "都察院" and x["name"] == "海瑞" for x in W(d)["roster"]),
    "play「户部由海瑞接任」→ 海瑞已在名册 → 调任（原都察院出缺、忠/好照旧）：%s" % out2.strip().splitlines()[0])
rc3, out3, _ = cli(d, "play", "罢冯保，着张鲸接任司礼监", env=bad); chk(rc3 == 0 and W(d)["roster"] and sim.wei_name(W(d)) == "张鲸", "play「罢冯保，着张鲸接任司礼监」→ 张鲸接任")
rc, out, _ = cli(d, "undo"); rc, out, _ = cli(d, "roster", "list"); chk(J(out)["来源"] == "存档 roster", "undo 逐步回退")
d0 = mk("z0b-"); rc, out, _ = cli(d0, "play", "着林知夏接任户部", env=bad)
chk(rc == 4 and H(d0) == h0, "无名册存档：人事旨意照旧交模型（模型不可用 → rc=4、不写档），与线上同")
for i in range(8): cli(d, "undo")
print("Z0 检查：" + ("通过" if OK[0] else "失败"))
