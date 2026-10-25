#!/usr/bin/env python3
"""X1 检查（不调模型）：募乡兵（act --type 募乡兵）、乡兵饷/练/逃散/慑倭、出兵 --from 乡兵:省、xiang show/set/disband、play 本地解析。
未募乡兵（存档无 xiang）时旧命令对 REF（e806991，赏赐 S2 版）逐字节不变。"""
import os, sys, json, glob, subprocess, tempfile, shutil
os.environ.setdefault("XCHAO_TEST_BASE", "/workspace/xchao-sim-testbase/20261023-live-R1")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from z_common import *
NOPI = {"XCHAO_PI": "/bin/false"}
NOW = "2026-10-25T10:00:00"
def T(d, *a, now=NOW, env=None): return cli(d, *a, env=dict(env or NOPI, **({"XCHAO_NOW": now} if now else {})))
def LOG(d): return open(os.path.join(d, "log.md"), encoding="utf-8").read()
def setw(d, f):
    w = W(d); f(w); json.dump(w, open(os.path.join(d, "world.json"), "w", encoding="utf-8"), ensure_ascii=False)
def unsaint(d): open(os.path.join(d, "log.md"), "w", encoding="utf-8").write(LOG(d).replace("（据：圣谕", "（据：董事会决议"))
MU = ["act", "--type", "募乡兵", "--target", "浙江", "--troops", "3"]
BY = ["--by", "圣裁 试：乡兵"]

# 0 未募乡兵：旧命令对 REF 逐字节不变
REF = os.environ.get("X1_REF", "e806991")
old = tempfile.mkdtemp(prefix="x1-old-"); new = mk("x1-new-")
for f in ("world.json", "log.md", "abm_state.npz"): shutil.copy2(os.path.join(new, f), old)
for f in CODE:
    b = subprocess.run(["git", "show", REF + ":" + f], cwd=DEV, capture_output=True)
    if b.returncode == 0: open(os.path.join(old, f), "wb").write(b.stdout)
    elif os.path.exists(os.path.join(old, f)): os.remove(os.path.join(old, f))
SEQ = [["--help"], ["act", "--help"], ["status"],
       ["act", "--type", "出兵", "--target", "倭寇", "--troops", "1", "--amount", "2", "--actor", "秦惊鸿", "--seed", "4"],
       ["act", "--type", "出兵", "--target", "北虏", "--troops", "3", "--actor", "秦惊鸿", "--text"],
       ["act", "--type", "出兵", "--target", "倭寇", "--troops", "99", "--actor", "秦惊鸿"],
       ["act", "--type", "拨款", "--target", "E04", "--amount", "30", "--actor", "秦惊鸿", "--seed", "5"],
       ["act", "--type", "赏赐", "--target", "宣大将士", "--amount", "2", "--src", "太仓", "--text"],
       ["act", "--type", "赈灾", "--target", "北直隶", "--amount", "5", "--actor", "顾惜珠"],
       ["undo"], ["shang", "show"], ["month"], ["status"]]
same = True
for c in SEQ:
    a, b = T(old, *c), T(new, *c)
    eq = a == b and H(old) == H(new) and LOG(old) == LOG(new)
    if not eq: print("  差：", c, a[0], b[0], a[1][-300:], "|", b[1][-300:], a[2][-300:], b[2][-300:])
    same &= eq
unsaint(old); unsaint(new)
a, b = T(old, "tick", "--slot", "2026-10-25", now="2026-10-25T19:00:00"), T(new, "tick", "--slot", "2026-10-25", now="2026-10-25T19:00:00")
same &= a == b and H(old) == H(new) and LOG(old) == LOG(new)
chk(same and "xiang" not in W(new), "未募乡兵：%d 条旧命令 + 空旬 tick 对 REF %s 逐字节同（rc/输出/world/log），存档无 xiang 键" % (len(SEQ) + 1, REF))
rc, out, _ = T(new, "act", "--type", "无此类", "--actor", "x"); chk(rc == 2 and "/赏赐/募乡兵" in out, "类别报错列出 募乡兵（预期之差）")
h = H(new); rc, out, _ = T(new, "xiang", "show"); chk(rc == 0 and "乡兵：无" in out and "cost_per_wan = 2" in out and H(new) == h, "xiang show：旧档只读不写")
rc, out, _ = T(new, "act", "--type", "出兵", "--target", "倭寇", "--troops", "1", "--actor", "秦惊鸿", "--from", "乡兵:浙江"); chk(rc != 0 and "乡兵已练成 0" in (out + _), "无乡兵时 出兵 --from 乡兵:浙江 → 拒")

# 1 募乡兵
d = mk("x1-"); w0 = W(d); t0 = w0["turn"]
rc, out, _ = T(d, *MU, "--note", "圣谕：募浙江乡兵三万"); r = J(out); w = W(d)
chk(rc == 0 and w["turn"] == t0 + 1 and r["判定"]["DC构成"] == "募兵·不掷骰" and r["主办"] == "秦惊鸿", "募乡兵：推进一旬、不掷骰、缺省兵部（秦惊鸿）主办")
chk(w["xiang"]["units"] == {"浙江": [{"n": 3.0, "left": 5, "t0": t0}]}, "乡兵按省另记（浙江 3 万，练余 5 旬；不入京营）")
chk(w["army"] == w0["army"], "京营/宣大等经制兵不动")
chk(round(w["acc"]["out"] - w0["acc"]["out"], 1) == 6.0 and any("募兵银 6.0 万两出太仓" in n for n in r["注"]), "募兵银 3万×2=6.0 万两 出太仓（记支出）")
chk(any("浙江民心 −2" in n for n in r["注"]) and "浙江乡兵" in r["变化"], "浙江民心 −2（0.5/万，取整，封顶 2）；变化列 浙江乡兵")
chk(round(r["账"]["军费"] - sum(w0["army"][k] for k in ("jingying", "xuanda", "jizhen", "newarmy")) * 10 / 36, 1) in (1.0, 1.1), "当旬即发乡兵饷（计入军费）")
L = LOG(d).splitlines()[-1]; chk("｜募乡兵 浙江 6万两（秦惊鸿）｜募兵·不掷骰 募成｜" in L, "起居注：" + L[:60])
chk(w["auto"]["last_adv"]["kind"] == "act", "last_adv kind=act（算一道旨）")
rc, out, _ = T(d, "status"); chk("乡兵：浙江 3万（练成0，练中3万余5旬）" in out, "status 列乡兵")
# 内帑/别名/非常例/拒
d2 = mk("x1-"); w0 = W(d2)
rc, out, _ = T(d2, "act", "--type", "募乡兵", "--target", "福建", "--troops", "2", "--src", "内帑"); r = J(out); w = W(d2)
chk(rc == 0 and w["nt"] == round(w0["nt"] - 4, 1) and "其余诸省" in w["xiang"]["units"] and any("并入其余诸省" in n for n in r["注"]), "福建→并入其余诸省；--src 内帑 扣内帑 4")
rc, out, _ = T(d2, "act", "--type", "募乡兵", "--target", "北直隶", "--troops", "1"); chk(rc == 0 and any("非常例" in n for n in J(out)["注"]), "北直隶募乡兵：照募，注「非常例」")
for bad, why in ((["--target", "火星", "--troops", "1"], "省名不识"), (["--target", "浙江"], "缺 --troops"), (["--target", "浙江", "--troops", "0.01"], "少于 min_n"),
                 (["--target", "浙江", "--troops", "1", "--src", "总会"], "src 不合")):
    h, lg = H(d2), LOG(d2); rc, out, err = T(d2, "act", "--type", "募乡兵", *bad); chk(rc != 0 and H(d2) == h and LOG(d2) == lg, "拒（%s）：不写档" % why)
h, lg = H(d2), LOG(d2); rc, out, _ = T(d2, "act", "--type", "募乡兵", "--target", "浙江", "--troops", "11"); chk(rc == 3 and "上限" in out and H(d2) == h, "逾每省上限 10 万 → rc=3 不写档")
setw(d2, lambda w: w.update(tc=5.0)); h = H(d2); rc, out, _ = T(d2, *MU); chk(rc == 3 and "不足募兵银 6.0" in out and H(d2) == h, "太仓 5 < 6 → rc=3 未募未推进")

# 2 饷/练/慑倭（直接调 tick，守恒）
sys.path.insert(0, d); os.chdir(d)
import sim as S, xiangbing as X
w = W(d); w["tc"] = 1000.0; w["wokou"] = 50; N = 12; paid = 0.0; notes = []; f0 = w["xiang"]["frac"].get("饷", 0)
for i in range(N): paid += X.tick(S, w, notes)
chk(abs(paid + w["xiang"]["frac"].get("饷", 0) - f0 - N * 1.05) < 1e-6 and round(1000 - w["tc"], 1) == round(paid, 1), "饷守恒：%d 旬实发 %.1f + 零头 %g = 3万×0.35×%d" % (N, paid, w["xiang"]["frac"].get("饷", 0) - f0, N))
chk(w["xiang"]["units"]["浙江"][0]["left"] == 0 and sum("练成" in n for n in notes) == 1, "练 6 旬（含募兵当旬）→ 练成，注一次")
chk(w["wokou"] < 50 and any("倭寇稍慑" in n for n in notes), "练成后驻浙：倭寇 50→%d（0.3/旬，零头结转）" % w["wokou"])
w["tc"] = -10.0; n0 = X.total(w, "浙江"); m0 = w["prov"]["浙江"]["min"]; notes = []; p = X.tick(S, w, notes)
chk(p == 0 and X.total(w, "浙江") == round(n0 * 0.7, 2) and w["prov"]["浙江"]["min"] == m0 - 1 and any("逃散" in n for n in notes), "太仓亏空：欠饷 100%% → 逃散 30%%（%g→%g 万）、浙江民心 −1、记注" % (n0, X.total(w, "浙江")))
w["tc"] = 0.5; n0 = X.total(w, "浙江"); notes = []; p = X.tick(S, w, notes)
chk(p == 0.5 and X.total(w, "浙江") < n0 and any("欠饷" in n for n in notes), "太仓只余 0.5：先发 0.5，其余按欠饷比例逃散")
os.chdir("/")

# 3 出兵 --from 乡兵:浙江
rc, out, _ = T(d, "act", "--type", "出兵", "--target", "倭寇", "--troops", "3", "--actor", "秦惊鸿", "--from", "乡兵:浙江"); chk(rc != 0 and "练中 3" in (out + _), "练未成：出兵 --from 拒（注练中数）")
unsaint(d)
for i, day in enumerate(("2026-10-25", "2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30")):
    T(d, "tick", "--slot", day, now=day + "T19:00:00")
w = W(d); chk(w["xiang"]["units"]["浙江"][0]["left"] == 0, "当日 tick 因已下旨不空推；其后 5 次 tick（5 旬）后练成（tick 也走乡兵结算）")
a0 = W(d)["army"]; rc, out, _ = T(d, "act", "--type", "出兵", "--target", "倭寇", "--troops", "3", "--amount", "3", "--actor", "秦惊鸿", "--from", "乡兵:浙江", "--seed", "7"); r = J(out); w = W(d)
chk(rc == 0 and w["army"] == a0 and r["判定"]["修正"].get("乡兵") == 1 and "空额" not in r["判定"]["修正"] and r["判定"]["修正"].get("拨银足额") == 2, "出兵 --from：京营不动；修正 乡兵+1、无空额、行粮 3≥3×1 足额 +2")
chk("(浙江乡兵)" in r["旨"] and X.total(w, "浙江") < 3, "折损从乡兵扣：%s；%s" % (r["旨"], r["变化"].get("浙江乡兵")))
for bad in ("乡兵:火星", "京营", "乡兵:宣大"):
    rc, out, err = T(d, "act", "--type", "出兵", "--target", "倭寇", "--troops", "1", "--actor", "秦惊鸿", "--from", bad); chk(rc != 0, "--from %s → 拒" % bad)

# 4 xiang set/disband + undo
d = mk("x1-"); T(d, *MU); w1 = W(d)
chk(T(d, "xiang", "set", "upkeep_per_wan", "0.5")[0] != 0, "xiang set 须 --by")
for k, v in (("upkeep_per_wan", "-1"), ("train_xun", "2.5"), ("coastal", "[\"火星\"]"), ("nokey", "1")): chk(T(d, "xiang", "set", k, v, *BY)[0] != 0, "拒 %s=%s" % (k, v))
rc, out, _ = T(d, "xiang", "set", "train_xun", "3", *BY); w = W(d)
chk(rc == 0 and w["xiang"]["cfg"]["train_xun"] == 3 and w["turn"] == w1["turn"] and "｜乡兵参数 train_xun：6 → 3｜据 圣裁 试" in LOG(d) and w["auto"]["last_kind"] == "xiang_set", "xiang set：不推进、记起居注与 xiang.log、last_kind=xiang_set")
rc, out, _ = T(d, "xiang", "disband", "浙江", "1", *BY); w = W(d)
chk(rc == 0 and X.total(w, "浙江") == 2 and w["turn"] == w1["turn"] and "｜乡兵遣散 浙江 1 万（余 2 万）｜不推进｜据" in LOG(d), "遣散 1 万：不推进、记起居注")
rc, _, _ = T(d, "undo"); chk(rc == 0 and X.total(W(d), "浙江") == 3, "undo 收回遣散")
rc, _, _ = T(d, "undo"); chk(rc == 0 and W(d)["xiang"]["cfg"] == {}, "再 undo 收回 xiang set")
rc, _, _ = T(d, "undo"); chk(rc == 0 and "xiang" not in W(d) and W(d)["turn"] == w1["turn"] - 1, "三 undo 收回募乡兵（存档回到无 xiang）")
T(d, *MU); rc, out, _ = T(d, "xiang", "disband", "浙江", *BY); chk(rc == 0 and W(d)["xiang"]["units"] == {}, "全数遣散")

# 5 skip_if_edict：当日募乡兵后 19:00 tick 不空推
d = mk("x1-"); unsaint(d); T(d, *MU, now="2026-10-25T10:00:00"); t1 = W(d)["turn"]
rc, out, _ = T(d, "tick", "--slot", "2026-10-25", now="2026-10-25T19:00:00"); chk(rc == 0 and W(d)["turn"] == t1, "skip_if_edict：当日募乡兵算一道旨 → tick 不空推")

# 6 赏赐 浙江乡兵 → 浙江民心
rc, out, _ = T(d, "act", "--type", "赏赐", "--target", "浙江乡兵", "--amount", "1", "--src", "太仓"); chk(rc == 0 and any("赏浙江乡兵" in n for n in J(out)["注"]), "赏赐 --target 浙江乡兵 → 浙江将士之例")

# 7 play：本地解析，不调模型
d = mk("x1-"); t0 = W(d)["turn"]
rc, out, _ = T(d, "play", "招募浙闽乡兵三万人，出内帑", "--json"); o = J(out)
chk(rc == 0 and o["命令"]["解析"] == "本地·募乡兵" and o["usage_total"]["usd"] == 0 and o["usage_total"]["tokens"] == 0 and W(d)["xiang"]["units"]["浙江"][0]["n"] == 3 and W(d)["turn"] == t0 + 1, "play「招募浙闽乡兵三万人，出内帑」：本地·募乡兵（解析不调模型；旬报模型 /bin/false 不可用→模板，0 token/0 元）、推进一旬")
chk("募兵不掷骰" in o.get("旬报", ""), "旬报：" + o.get("旬报", "").replace("\n", " / ")[:80])
rc, out, _ = T(d, "play", "以浙江乡兵三万剿倭"); chk(rc == 3 and "练成 0" in out and W(d)["turn"] == t0 + 1, "play「以浙江乡兵三万剿倭」练未成 → 拒、不推进")
sys.path.insert(0, d); import play as P
w = W(d)
for e, exp in (("募浙江乡兵三万", ["浙江", "3"]), ("募浙兵30000人", ["浙江", "3"]), ("募福建乡兵二万", ["其余诸省", "2"]), ("着太仓银募浙江乡兵1.5万", ["浙江", "1.5"]),
               ("募浙江乡兵三万五千人", ["浙江", "3.5"]), ("募乡兵三万", None), ("赏秦惊鸿五十两", None)):
    a = P.xb_argv(S, w, e); chk((a is None and exp is None) or (a and [a[4], a[6]] == exp), "解析「%s」→ %s" % (e, a and a[1:7]))
try: P.xb_guard(S, {"prov": w["prov"]}, "调乡兵剿倭", ["act", "--type", "出兵", "--target", "倭寇"]); g = False
except P.PlayError: g = True
chk(g, "模型拟 出兵 而原旨言乡兵、存档无乡兵 → 拒（不以京营代记）")
chk(P.xb_guard(S, w, "调浙江乡兵剿倭", ["act", "--type", "出兵", "--target", "倭寇"])[-2:] == ["--from", "乡兵:浙江"], "有乡兵 → 补 --from 乡兵:浙江")
chk(P.xb_guard(S, w, "发京营剿倭", ["act", "--type", "出兵"]) == ["act", "--type", "出兵"], "原旨不言乡兵 → 不动")
pr = P.parse_prompt(S, w, "x"); pr0 = P.parse_prompt(S, {k: v for k, v in w.items() if k != "xiang"}, "x")
chk("募乡兵" in pr and "from（仅 出兵）" in pr and "from（仅" not in pr0, "提示词：列募乡兵；有乡兵才列 from")

# 8 上奏附拟办命令（E13 将走此路）
d = mk("x1-"); rc, out, err = T(d, "zou", "--who", "沈清漪", "--text", "请募浙江乡兵三万", "--plan", "act --type 募乡兵 --target 浙江 --troops 3 --note 平倭")
chk(rc == 0 and J(out).get("拟办"), "zou --plan 「act --type 募乡兵 …」试算通过、立奏")
print("X1 全部通过" if OK[0] else "X1 有失败"); sys.exit(0 if OK[0] else 1)
