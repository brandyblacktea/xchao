"""A7 dispatch（只派单不推进，与 tick 共用每天上限、每次 ≤2、去重）+ roster sync（bots.json → 名册；职掌重叠交所属首长；首长按参数找）。"""
import os, sys, json, shutil
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from z_common import *
NOPI = {"XCHAO_PI": "/bin/false"}
def T(d, *a): return cli(d, *a, env=NOPI)
HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
def core(w): return {k: v for k, v in w.items() if k != "auto"}
# ---- dispatch
d = mk("a7-"); T(d, "auto", "on", "--by", "x"); C = W(d)["auto"]["cfg"]
chk(C["time"] == "19:00" and C["dispatch_slots"] == ["早", "12:00"] and C["dispatch_per_run"] == 2, "初值：tick 19:00、派单 早/12:00、每次 ≤2")
rc, out, _ = T(d, "dispatch"); chk(rc == 0 and out.strip().splitlines()[-1] == "唤醒谁: 无", "无待叫 → 唤醒谁: 无")
w = W(d); w["auto"]["defer"] = [{"to": n, "lvl": 2, "id": "X%d" % i, "kind": "测"} for i, n in enumerate(["顾惜珠", "秦惊鸿", "林婉清", "陆璇玑", "顾惜珠"])]
json.dump(w, open(os.path.join(d, "world.json"), "w", encoding="utf-8"), ensure_ascii=False)
w0 = W(d); nb = len(os.listdir(os.path.join(d, "backups"))); log0 = open(os.path.join(d, "log.md"), encoding="utf-8").read()
rc, out, _ = T(d, "dispatch", "--slot", "12:00"); w1 = W(d); last = out.strip().splitlines()[-1]
chk(rc == 0 and last.count("、") == 1, "每次最多叫 2 人：%s" % last)
chk(core(w1) == core(w0) and w1["turn"] == w0["turn"] and w1["tc"] == w0["tc"] and w1["nt"] == w0["nt"], "dispatch 不动回合/太仓/内帑/其余存档")
chk(len(os.listdir(os.path.join(d, "backups"))) == nb and open(os.path.join(d, "log.md"), encoding="utf-8").read() == log0, "dispatch 不留备份、不写 log")
rc, out, _ = T(d, "dispatch"); last2 = out.strip().splitlines()[-1]
chk(last2.count("、") == 0 and last2 != "唤醒谁: 无", "今日上限 3：第二次只叫 1 人：%s" % last2)
woke = set(last.split(": ")[1].split("、") + last2.split(": ")[1].split("、"))
rc, out, _ = T(d, "dispatch"); chk(out.strip().splitlines()[-1] == "唤醒谁: 无", "今日 3 人已满 → 无")
rc, out, _ = T(d, "tick", "--slot", __import__("datetime").date.today().isoformat()); lt = out.strip().splitlines()[-1]
chk(rc == 0 and lt == "唤醒谁: 无" and W(d)["turn"] == 1, "tick 与 dispatch 共用每天上限：已满则 tick 不再叫（回合照推）：%s" % lt)
chk("顾惜珠" in woke and sum(1 for x in W(d)["auto"]["defer"] if x["to"] == "顾惜珠") == 0, "同人两件只叫一次，叫过即出顺延（不重叫）")
rc, out, _ = T(d, "auto", "set", "dispatch_slots", "早,13:30", "--by", "测"); chk(rc == 0 and W(d)["auto"]["cfg"]["dispatch_slots"] == ["早", "13:30"], "dispatch_slots 可改（--by）")
rc, out, _ = T(d, "auto", "set", "dispatch_slots", "中午", "--by", "测"); chk(rc == 3, "dispatch_slots 须为 早 或 HH:MM")
rc, out, _ = T(d, "auto", "set", "time", "19:30", "--by", "测"); chk(rc == 0 and W(d)["auto"]["cfg"]["time"] == "19:30", "推进时刻是参数")
d0 = mk("a7z-"); rc, out, _ = T(d0, "dispatch"); chk(rc == 3, "auto 关 → dispatch 拒、不写档")
# ---- roster sync
d = mk("a7s-"); T(d, "auto", "on", "--by", "x"); shutil.copy(os.path.join(HERE, "tools", "bots_live.json"), os.path.join(d, "bots.json"))
s0 = T(d, "status")[1]; m0 = T(d, "month")[1]; w0 = W(d)
rc, out, _ = T(d, "roster", "sync"); chk(rc != 0, "sync 须 --by")
rc, out, _ = T(d, "roster", "sync", "--by", "测 bot 回传"); J = json.loads(out); w = W(d)
chk(rc == 0 and set(J["新进"]) == {"林知夏", "许静姝", "温婉宁"} and J["无bot"] == ["温婉宁"] and len(w["roster"]) == 18, "新人 add；有 bot 17、无 bot 温婉宁")
chk(w["turn"] == 0 and {k for k in set(w) | set(w0) if w.get(k) != w0.get(k)} <= {"roster", "roster_hist", "loy", "auto"} and w["loy"]["许静姝"] == [65, 50], "不推进；只动名册/忠好默认/auto 待定")
chk(T(d, "month")[1] == m0, "month 不变")
it = J["人事待定"]; chk(len(it) == 1 and it[0]["交"] == "苏婉诗" and it[0]["抄送"] == ["魏芷凝"] and "董事会决议" in it[0]["文"] and "上奏" in it[0]["文"], "职掌重叠 → 交总会总裁苏婉诗、抄送司礼监，文含董事会决议/上奏两路")
ib = open(os.path.join(d, "inbox", "苏婉诗.jsonl"), encoding="utf-8").read(); chk(it[0]["id"] in ib and it[0]["id"] in open(os.path.join(d, "inbox", "魏芷凝.jsonl"), encoding="utf-8").read(), "入苏婉诗收件箱，抄送魏芷凝")
chk(any(x["to"] == "苏婉诗" and x["kind"] == "人事重叠" for x in w["auto"]["defer"]), "入顺延待叫（dispatch/tick 叫苏婉诗）")
chk(any(r["name"] == "温婉宁" and r["post"] == "总会人力" for r in w["roster"]), "温婉宁留在名册、职务不变")
rc, out, _ = T(d, "roster", "sync", "--by", "测 再同步"); chk(not json.loads(out)["人事待定"] and len(W(d)["auto"]["renshi"]) == 1, "再同步：不重复生成事项")
sys.path.insert(0, d)
import sim, auto
w = W(d); chk(auto.has_bot(sim, w, "许静姝") and not auto.has_bot(sim, w, "温婉宁"), "有 bot_id 者可叫醒，无者只记录")
w["auto"]["cfg"]["unit_heads"]["总会"] = "CFO"; chk(auto.unit_head(sim, w, "总会") == "陆清晏", "首长按参数 unit_heads 找（改作 CFO → 陆清晏）")
rc, out, _ = T(d, "auto", "set", "unit_heads", '{"总会": "COO", "朝廷": "首辅"}', "--by", "测"); chk(rc == 0 and W(d)["auto"]["cfg"]["unit_heads"]["总会"] == "COO", "unit_heads 可 auto set --by")
T(d, "auto", "set", "unit_heads", '{"总会": "总裁", "朝廷": "首辅", "后宫": "贵妃"}', "--by", "复原")
# 职务变动 → 改任；不在 bots.json → 列出不删
b = json.load(open(os.path.join(d, "bots.json"), encoding="utf-8")); L = b["bots"]
next(x for x in L if x["姓名"] == "林知夏")["职务"] = "贤妃·总会 CIO"; L[:] = [x for x in L if x["姓名"] != "刘飞燕"]
json.dump(b, open(os.path.join(d, "bots.json"), "w", encoding="utf-8"), ensure_ascii=False)
rc, out, _ = T(d, "roster", "sync", "--by", "测 改任"); J = json.loads(out)
chk(J["改任"] and "林知夏" in J["改任"][0] and J["待圣裁（不在 bots.json）"] == ["刘飞燕"] and any(r["name"] == "刘飞燕" for r in W(d)["roster"]), "职务变 → 改任；不在 bots.json 者列出不删")
# 总裁以董事会决议去温婉宁 → 事项自结
rc, out, _ = T(d, "roster", "remove", "温婉宁", "--by", "董事会决议 测"); chk(rc == 0 and "自结" in out and not W(d)["auto"]["renshi"][0]["open"], "重叠一方去职 → 人事事项自结")
# 坏 bots.json
json.dump({"bots": [{"姓名": "甲"}]}, open(os.path.join(d, "bots.json"), "w", encoding="utf-8")); h = H(d)
rc, out, _ = T(d, "roster", "sync", "--by", "测"); chk(rc != 0 and H(d) == h, "bots.json 缺字段 → 拒、不写档")
# auto 关的旧档：sync 仍可用（不生成事项，只列重叠）
d2 = mk("a7t-"); shutil.copy(os.path.join(HERE, "tools", "bots_live.json"), os.path.join(d2, "bots.json"))
rc, out, _ = T(d2, "roster", "sync", "--by", "测"); chk(rc == 0 and "自动推进未开" in out and not os.path.exists(os.path.join(d2, "inbox")), "auto 关：只列重叠、不写收件箱")
# 名册后 play 主办名单、路由跟着走
w = W(d2); chk(sim.duty_text(w, [("言官", "言官"), ("次辅", "次辅·内阁")]) == "次辅 谢昭宁", "主办名单随名册（言官出缺、谢昭宁任次辅）")
# 线上旧存档（12:08 开 auto 时尚无新参数）：show/dispatch/zou 闸都取初值
d3 = mk("a7o-"); T(d3, "auto", "on", "--by", "x"); w = W(d3)
for k in ("time", "dispatch_slots", "dispatch_per_run", "zou_per_xun", "zou_merge", "unit_heads", "nobot_posts"): w["auto"]["cfg"].pop(k, None)
w["auto"]["cfg"]["time"] = "20:41"; json.dump(w, open(os.path.join(d3, "world.json"), "w", encoding="utf-8"), ensure_ascii=False)
rc, out, _ = T(d3, "auto", "show"); J = json.loads(out) if rc == 0 else {}
chk(rc == 0 and J["参数"]["dispatch_slots"]["值"] == ["早", "12:00"] and "注" in J["参数"]["zou_per_xun"], "旧存档缺新参数：auto show 取初值并注明")
chk(T(d3, "dispatch")[0] == 0, "旧存档缺新参数：dispatch 可用")
for k in range(3): T(d3, "zou", "--who", "顾惜珠", "--text", "奏%d" % k)
chk(len(W(d3)["auto"].get("zq", [])) == 1, "旧存档缺新参数：上奏闸按初值 2")
rc, out, _ = T(d3, "auto", "set", "time", "19:00", "--by", "测"); chk(rc == 0 and "20:41" in out and W(d3)["auto"]["cfg"]["time"] == "19:00", "time 20:41 → 19:00（--by）")
print("A7 检查：" + ("通过" if OK[0] else "失败"))
