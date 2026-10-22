"""Z1 总会账本：开关/undo 往返、status 一行、规矩参数（rule set --by 记 log）、注资、--src 总会 分流与大额加签。"""
import os, sys, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from z_common import *
d = mk("z1-"); w0 = W(d); h0 = H(d)
rc, out, _ = cli(d, "zh", "on"); chk(rc == 3 and H(d) == h0, "zh on 不带 --by → 拒")
rc, out, _ = cli(d, "zh", "on", "--by", "圣裁 2026-10-22 10:13"); w = W(d)
names = {r["name"]: r for r in w["roster"]}
chk(rc == 0 and w["zh"]["cash"] == 0 and w["zh"]["assets"] == [] and w["turn"] == 0, "zh on：空账本（10/25 前无资产、不挂暂定皇庄），不推进")
chk(names.get("林知夏", {}).get("org") == "总会" and "CIO" in names["林知夏"]["fen"] and names.get("温婉宁", {}).get("fen") == "总人力资源官", "林知夏（CIO）、温婉宁（总人力资源官）进名册")
R = w["zh"]["rule"]; chk(R["split"] == [0.4, 0.4, 0.2] and R["big"] == 5.0, "规矩初值：三分 4/4/2、加签门槛 5 万两（存档参数）")
chk(all(k in w for k in ("tc", "nt")) and w["tc"] == w0["tc"] and w["nt"] == w0["nt"], "开总会不动太仓/内帑")
rc, st, _ = cli(d, "status"); chk("总会 银0.0 储0.0" in st and "三分 4/4/2" in st and "名册：朝廷" in st, "status 多出 名册/总会 行：" + [l for l in st.splitlines() if l.startswith("总会")][0])
rc, out, _ = cli(d, "zh", "rule", "set", "split", "0.5,0.3,0.3", "--by", "董事会决议1"); chk(rc == 3, "三分和≠1 → 拒")
rc, out, _ = cli(d, "zh", "rule", "set", "big", "8", "--by", "董事会决议 2026-10-30 第2号"); w = W(d)
chk(rc == 0 and w["zh"]["rule"]["big"] == 8.0 and w["zh"]["rule_log"][-1]["by"].startswith("董事会决议"), "rule set big 8：改存档参数、记出处")
chk("总会规矩 big：5.0 → 8.0（据：董事会决议 2026-10-30 第2号）" in open(os.path.join(d, "log.md"), encoding="utf-8").read(), "改规矩记 log")
rc, out, _ = cli(d, "zh", "rule", "set", "yield", "5", "--by", "x"); chk(rc == 3, "超出范围的参数（yield=5）→ 拒")
rc, out, _ = cli(d, "zh", "rule", "list"); chk(rc == 0 and J(out)["big"]["值"] == 8.0, "rule list 只读")
cli(d, "zh", "rule", "set", "big", "5", "--by", "董事会决议 复原")
rc, out, _ = cli(d, "zh", "inject", "200", "--by", "x"); chk(rc == 3, "注资超内帑 → 拒")
nw0 = W(d)["fac"]["neiwan"]
rc, out, _ = cli(d, "zh", "inject", "50", "--by", "圣旨：内帑注资总会五十万两"); w = W(d)
chk(rc == 0 and w["nt"] == w0["nt"] - 50 and w["zh"]["cash"] == 50 and w["fac"]["neiwan"] == nw0, "注资 50：内帑→总会，内廷不扣（圣裁第2条）")
chk(w["turn"] == 0, "注资不推进回合")
# --src 总会：开时从总会出，太仓不动
tc0 = w["tc"]
rc, out, _ = cli(d, "act", "--type", "拨款", "--target", "匠人学堂", "--amount", "20", "--src", "总会", "--need", "20", "--actor", "苏婉诗"); r = J(out); w = W(d)
chk(rc == 0 and w["zh"]["cash"] == 30 and any("苏婉诗加签" in n for n in r["注"]), "拨款 --src 总会 20：总会银库 50→30，≥5 万两由总裁苏婉诗加签：%s" % [n for n in r["注"] if "总会" in n])
chk(abs((w["tc"] - tc0) - (r["账"]["税入"] - r["账"]["军费"])) < 0.15 or "太仓" in json.dumps(r["随机事件"], ensure_ascii=False), "太仓只走本旬常例收支（不为总会出钱）")
# 总裁出缺 → 大额拒
cli(d, "roster", "remove", "苏婉诗", "--by", "测试")
h1 = H(d); rc, out, _ = cli(d, "act", "--type", "拨款", "--target", "货栈", "--amount", "10", "--src", "总会", "--need", "10", "--actor", "顾惜珠")
chk(rc == 3 and "加签" in out and H(d) == h1, "总裁出缺：总会大额（10≥5）→ 拒、不写档")
rc, out, _ = cli(d, "act", "--type", "拨款", "--target", "小渠", "--amount", "2", "--src", "总会", "--need", "2", "--actor", "顾惜珠"); chk(rc == 0, "小额（2<5）不须加签")
cli(d, "undo"); cli(d, "undo")
# off/on 往返：undo 回原样
d2 = mk("z1b-"); h = H(d2); cli(d2, "zh", "on", "--by", "x"); cli(d2, "zh", "inject", "10", "--by", "x"); ws = W(d2)
cli(d2, "zh", "off", "--by", "x"); w = W(d2); chk("zh" not in w and w["zh_saved"]["cash"] == 10, "zh off：账本存于 zh_saved")
rc, st, _ = cli(d2, "status"); chk("总会 银" not in st, "关后 status 无总会行")
rc, out, _ = cli(d2, "act", "--type", "拨款", "--target", "小渠", "--amount", "2", "--src", "总会", "--need", "2", "--actor", "顾惜珠"); w = W(d2)
chk(rc == 0 and w["zh_saved"]["cash"] == 10 and w["acc"]["out"] >= 2, "功能关：--src 总会 照旧扣太仓（圣裁第3条）")
cli(d2, "undo"); cli(d2, "zh", "on", "--by", "x"); chk(W(d2)["zh"] == ws["zh"], "zh on 复原账本")
for _ in range(4): cli(d2, "undo")
chk(H(d2) == h, "undo 往返回到原样（world 逐字节）")
print("Z1 检查：" + ("通过" if OK[0] else "失败"))
