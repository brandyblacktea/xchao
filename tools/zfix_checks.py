"""开放旨意两处修补：(a) 开廷议那旬「待圣裁」列出新廷议；(b′) 世外之事只标注、挂待票拟（皇上 10/22 10:30），准→照价真付+掷骰，驳→罢议。"""
import os, sys, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from z_common import *
import o1_checks_data as X
d = mk("zf-"); w0 = W(d)
rc, out, _ = cli(d, "open", "--plan", json.dumps(X.EX["迁都"], ensure_ascii=False), "--note", "迁都南京"); r = J(out)
chk(rc == 0 and r["待圣裁"][0].startswith(r["主项"][0]) and "廷议待圣裁" in r["待圣裁"][0], "(a) 廷议那旬：待圣裁首列 %s" % r["待圣裁"][0])
sys.path.insert(0, DEV); import play
dg = play.digest(r); t = play.template_report(dg, "迁都南京"); chk(r["主项"][0] in [l for l in t.splitlines() if l.startswith("待圣裁")][0], "(a) 旬报（模板）待圣裁行含 %s" % r["主项"][0])
d = mk("zf2-"); w0 = W(d); h0 = H(d)
plan = {"title": "白日飞升", "actor": "柳如烟", "ops": [{"op": "project", "name": "法坛", "kind": "礼仪", "tier": "中"}, {"op": "adj", "key": "民心:全国", "dir": "+", "tier": "小"}]}
rc, out, _ = cli(d, "open", "--plan", json.dumps(plan, ensure_ascii=False), "--note", "朕欲白日飞升，速备法坛。"); r = J(out); w1 = W(d)
eid = r["主项"][0]; e = next(x for x in w1["active"] if x["id"] == eid)
chk(rc == 0 and r.get("状态") == "待票拟" and e["k"] == "decide" and e.get("sw") == "飞升", "(b′) 世外 → 标「世外」挂待票拟 %s（rc=0、状态=待票拟）" % eid)
chk(w1["acc"]["out"] == w0["acc"]["out"] and w1["nt"] == w0["nt"] and not any(x.get("k") == "project" and x.get("src") == "open" for x in w1["active"]), "(b′) 不立项、不扣钱（太仓 %.1f→%.1f 只有本旬常例收支）" % (w0["tc"], w1["tc"]))
chk(r["判定"]["结果"] == "待票拟" and r["判定"]["d20"] == 0, "(b′) 不掷骰")
chk("待内阁票拟、司礼监批红，呈皇上裁定" in r["待圣裁"][0] and r["唤醒"] == ["沈清漪", "魏芷凝"], "(b′) 待圣裁首列写明票拟批红；唤醒 内阁/司礼监：%s" % r["唤醒"])
dg = play.digest(r); t = play.template_report(dg, "朕欲白日飞升，速备法坛。")
chk("待内阁票拟、司礼监批红，呈皇上裁定" in t.splitlines()[2] and "待内阁票拟" in [l for l in t.splitlines() if l.startswith("待圣裁")][0], "(b′) 旬报骰行与待圣裁行写明：\n" + t)
rc, st, _ = cli(d, "status"); chk("世外·待票拟批红" in st, "(b′) status 标「世外·待票拟批红」")
tc1 = W(d)["tc"]
rc, out, _ = cli(d, "open", "--confirm", eid, "--note", "准"); r2 = J(out); w2 = W(d)
proj = [x for x in w2["active"] if x.get("src") == "open" and x.get("k") == "project"]
chk(rc == 0 and r2["判定"]["d20"] > 0 and "廷议" not in r2["判定"]["DC构成"], "(b′) 准 → 照常掷骰（d20=%d DC%d %s），不加廷议增减" % (r2["判定"]["d20"], r2["判定"]["DC"], r2["判定"]["结果"]))
chk((proj and proj[0].get("fund", 0) > 0) or r2["判定"]["结果"] == "大败", "(b′) 准 → 按价目表真付首付、立项：%s" % [(x["id"], x["t"], x.get("fund"), x.get("cost")) for x in proj])
d3 = mk("zf3-"); cli(d3, "open", "--plan", json.dumps(plan, ensure_ascii=False), "--note", "朕欲白日飞升，速备法坛。"); w = W(d3); dang = w["dang"]
rc, out, _ = cli(d3, "open", "--veto", eid); w = W(d3); chk(rc == 0 and not any(x["id"] == eid for x in w["active"]) and w["dang"] == dang, "(b′) 驳 → 罢议销去，不加减党争（不判准驳）")
# 账本硬限制仍在：白得好处、超卡数
nf = {"title": "飞升", "actor": "柳如烟", "ops": [{"op": "adj", "key": "民心:全国", "dir": "+", "tier": "大"}]}
rc, out, _ = cli(d3, "open", "--plan", json.dumps(nf, ensure_ascii=False), "--note", "不费一钱，白日飞升"); chk(rc == 3 and "白得" in out, "(b′) 世外+白得好处 → 仍按账本规矩拒 rc=3")
big = {"title": "飞升", "actor": "柳如烟", "ops": [{"op": "adj", "key": "民心:浙江", "dir": "-", "tier": "小"}] * 5}
rc, out, _ = cli(d3, "open", "--plan", json.dumps(big, ensure_ascii=False), "--note", "白日飞升"); chk(rc == 3 and "至多" in out, "(b′) 世外+超卡数 → 仍拒 rc=3")
# play：假 pi 拒世外 → 程序兜底为礼仪小工程+剧情，挂票拟，退出码 5；「准」本地准行
fake = {"XCHAO_PI": os.path.join(DEV, "tools", "fake_pi_canned.py")}
d4 = mk("zf4-"); rc, out, _ = cli(d4, "play", "朕欲白日飞升，速备法坛。", env=fake)
chk(rc == 5 and "待内阁票拟" in out, "(b′) play 世外 → 退出码 5（rc=%d；已推进一旬、已写档、待票拟；假模型旬报漏写 → 模板）：\n%s" % (rc, out))
rc, out, _ = cli(d4, "play", "准", env=fake); chk(rc == 0 and W(d4)["turn"] == 2, "(b′) play「准」→ 本地准行（rc=0）")
print("修补检查：" + ("通过" if OK[0] else "失败"))
