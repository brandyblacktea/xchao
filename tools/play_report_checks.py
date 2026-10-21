"""旬报改版离线检查（不调模型）：要点挑选、成数、模板旬报、数字校验（汉字/成数→阿拉伯、挂错对象）。用法：play_report_checks.py r1.json …"""
import sys, os, json
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import play
ok = True
def chk(c, m):
    global ok; ok &= bool(c); print(("✓ " if c else "✗ ") + m)
for v, s in [(20, "二成"), (85, "八成五"), (5, "半成"), (0, "零"), (100, "十成"), (25, "二成五"), (7, "零成七"), (50, "五成")]:
    chk(play.cheng(v) == s and (v == 0 or play.cheng2num(s) == v), "成数 %d ↔ %s" % (v, s))
chk(play.normalize("进度二成→八成五，银三十万两，兵两万") == "进度20→85，银30万两，兵2万", "normalize：" + play.normalize("进度二成→八成五，银三十万两，兵两万"))
for f in sys.argv[1:]:
    res = json.load(open(f, encoding="utf-8")); dg = play.digest(res); t = play.template_report(dg, "")
    src = json.dumps(res, ensure_ascii=False) + json.dumps(dg, ensure_ascii=False)
    print("---", f, "\n" + t)
    chk(len(t.splitlines()) <= 8, "模板 ≤8 行"); chk(not play.bad_numbers(t, src), "模板数字全对 %s" % play.bad_numbers(t, src))
    chk(not play.misplaced(t, res, dg), "模板无错配 %s" % play.misplaced(t, res, dg))
    chk(not any("新军马匹" in l for l in t.splitlines() if l.startswith("果")) or "E05" in res["旨"] or "出兵" in res["旨"], "果行不列旁项进度")
# 张冠李戴：把两个省的民心对调
r = json.load(open(sys.argv[2], encoding="utf-8")); dg = play.digest(r)
good = "账：太仓 371.6→363.1（税入%s，军费%s）；北直隶民心59→62。" % (r["账"]["税入"], r["账"]["军费"])
bad = "账：太仓 371.6→363.1（税入%s，军费%s）；浙江民心59→62。" % (r["账"]["税入"], r["账"]["军费"])
chk(not play.misplaced(good, r, dg), "正确归属不误报 %s" % play.misplaced(good, r, dg))
chk(play.misplaced(bad, r, dg), "甲省之数写在乙省名下 → 查出 %s" % play.misplaced(bad, r, dg))
chk(play.misplaced("账：太仓 371.6→363.1（税入%s，军费%s）" % (r["账"]["军费"], r["账"]["税入"]), r, dg), "税入/军费对调 → 查出")
t9 = "果：宣府烽堠进度八成五→九成五。"; chk(play.bad_numbers(t9, json.dumps(r, ensure_ascii=False) + json.dumps(dg, ensure_ascii=False)) and play.misplaced(t9, r, dg), "成数写错（九成五）→ 查出 %s" % play.misplaced(t9, r, dg))
print("play 旬报检查：%s" % ("通过" if ok else "失败")); sys.exit(0 if ok else 1)
