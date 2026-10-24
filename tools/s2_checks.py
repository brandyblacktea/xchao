#!/usr/bin/env python3
"""S2 检查（不调模型）：赏赐参数 advance（0=只记账、不推进旬）与 book_skip。
缺省 advance=1 时对 S1（HEAD 旧码）逐字节不变；advance=0：扣银/忠/民心/滥赏照算、写起居注与备份，回合/日期/随机事件/ticks 不动；
不足拒；undo 可收回（前一步是空旬也不挡）、shang set 亦可收回；book_skip=1 当日/本槽 tick 不空推，=0 照推；旁类旨意照常推进；play 只记账不调模型。"""
import os, sys, json, glob, subprocess, tempfile
os.environ.setdefault("XCHAO_TEST_BASE", "/workspace/xchao-sim-testbase/20261023-live-R1")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from z_common import *
NOPI = {"XCHAO_PI": "/bin/false"}
FAKE = {"XCHAO_PI": os.path.join(DEV, "tools", "fake_pi_canned.py")}
NOW = "2026-10-25T10:00:00"
def T(d, *a, now=NOW, env=None): return cli(d, *a, env=dict(env or NOPI, **({"XCHAO_NOW": now} if now else {})))
def LOG(d): return open(os.path.join(d, "log.md"), encoding="utf-8").read()
def setw(d, f):
    w = W(d); f(w); json.dump(w, open(os.path.join(d, "world.json"), "w", encoding="utf-8"), ensure_ascii=False)
def nbk(d): return len(glob.glob(os.path.join(d, "backups", "*.json")))
def TK(d): p = os.path.join(d, "ticks.jsonl"); return open(p, encoding="utf-8").read() if os.path.exists(p) else ""
BY = ["--by", "圣裁 试：赏赐只记账"]

# 0 缺省 advance=1：对 S1 旧码（REF）逐字节不变（含赏赐命令）
REF = os.environ.get("S2_REF", "dab7b03")
old = tempfile.mkdtemp(prefix="s2-old-"); new = mk("s2-new-")
for f in ("world.json", "log.md", "abm_state.npz"): shutil.copy2(os.path.join(new, f), old)
for f in CODE: open(os.path.join(old, f), "wb").write(subprocess.run(["git", "show", REF + ":" + f], cwd=DEV, capture_output=True).stdout)
SEQ = [["--help"], ["act", "--help"], ["status"],
       ["act", "--type", "拨款", "--target", "E04", "--amount", "30", "--actor", "秦惊鸿", "--seed", "5"],
       ["act", "--type", "赏赐", "--target", "秦惊鸿", "--amount", "0.005"],
       ["act", "--type", "赏赐", "--target", "宣大将士", "--amount", "25", "--src", "太仓", "--text"],
       ["act", "--type", "赏赐", "--target", "秦惊鸿", "--amount", "999"],
       ["act", "--type", "查案", "--target", "E01", "--actor", "温若兰", "--text"],
       ["undo"], ["shang", "set", "loy_ceil", "190", "--by", "x"], ["status"]]
same = True
for c in SEQ:
    a, b = T(old, *c), T(new, *c)
    eq = a == b and H(old) == H(new) and LOG(old) == LOG(new)
    if not eq: print("  差：", c, a[0], b[0], a[1][-200:], "|", b[1][-200:])
    same &= eq
chk(same, "缺省 advance=1：%d 条命令（含赏赐/不足/undo）对 S1 旧码 rc/输出/world/log 逐字节同" % len(SEQ))
rc, out, _ = T(new, "shang", "show"); chk(rc == 0 and "advance = 1（初值 1，0–1）" in out and "book_skip = 1" in out, "shang show 列出 advance/book_skip")

# 1 advance=0：只记账
d = mk("s2-"); w0 = W(d); t0, dt0 = w0["turn"], w0["date"]
rc, out, _ = T(d, "shang", "set", "advance", "0", *BY); w = W(d)
chk(rc == 0 and w["shang"]["cfg"]["advance"] == 0 and w["turn"] == t0 and "｜赏赐参数 advance：1 → 0｜据 圣裁 试" in LOG(d), "shang set advance 0：不推进、记起居注")
for bad in ("0.5", "2", "-1"): chk(T(d, "shang", "set", "advance", bad, *BY)[0] != 0, "advance 只许 0/1（拒 %s）" % bad)
chk(T(d, "shang", "set", "book_skip", "0.5", *BY)[0] != 0, "book_skip 只许 0/1")
tk0, bk0, w1 = TK(d), nbk(d), W(d)
rc, out, _ = T(d, "act", "--type", "赏赐", "--target", "秦惊鸿", "--amount", "0.005", "--src", "内帑", "--note", "圣谕：赏秦惊鸿银五十两"); r = J(out); w = W(d)
chk(rc == 0 and r["推进"] is False and r["只记账"] and r["回合"] == t0 and w["turn"] == t0 and w["date"] == dt0 and "随机事件" not in r, "只记账：回合/日期不动、无随机事件")
chk(w["loy"]["秦惊鸿"][0] == w1["loy"].get("秦惊鸿", [65])[0] + 1 and w["shang"]["frac"]["银:内帑"] == 0.005 and w["nt"] == w1["nt"], "忠 +1（缺省 65→66）、零头 0.005、内帑不动")
chk(w["tc"] == w1["tc"] and w["acc"] == w1["acc"] and w["active"] == w1["active"] and w["beilu"] == w1["beilu"] and TK(d) == tk0, "太仓/月账累计/在办事项/北虏/ticks 皆不动（无结算、无事件、无 tick）")
chk(nbk(d) == bk0 + 1 or nbk(d) >= 10, "写了备份（undo 可收回）")
L = LOG(d).splitlines()[-1]; chk(L.startswith("- R%d %s｜赏赐 秦惊鸿 0.005万两（内帑，苏婉诗）｜只记账·不推进｜秦惊鸿忠" % (t0, dt0)) and "｜旨：圣谕：赏秦惊鸿银五十两" in L, "起居注：" + L[:70])
chk(w["auto"]["last_kind"] == "shang" and w["auto"]["last_adv"]["kind"] == "act" and w["auto"]["last_adv"]["turn"] == t0, "自动推进：last_kind=shang；book_skip=1 记 last_adv（算一道旨）")
rc, out, _ = T(d, "act", "--type", "赏赐", "--target", "秦惊鸿", "--amount", "5", "--text"); w = W(d)
chk(rc == 0 and "（不推进）" in out and "第2次，×0.5" in out and w["turn"] == t0 and w["nt"] == w1["nt"] - 5, "同旬再赏：--text、递减 ×0.5、内帑 −5（零头另记）")
for x in ("宣大将士", "顾惜珠", "顾惜珠"): T(d, "act", "--type", "赏赐", "--target", x, "--amount", "0.1")
chk(any("频赏" in n for n in [l for l in LOG(d).splitlines()[-1:]]) or "频赏" in json.dumps(J(T(d, "act", "--type", "赏赐", "--target", "秦惊鸿", "--amount", "0.1")[1]), ensure_ascii=False), "同一旬内多赏：频赏窗口照算")
S = W(d)["shang"]; tot = round(sum(h["amt"] for h in S["hist"]), 6)
chk(abs((w1["nt"] - W(d)["nt"]) + (w1["tc"] - W(d)["tc"]) + S["frac"].get("银:内帑", 0) + S["frac"].get("银:太仓", 0) - tot) < 1e-6, "守恒：实扣 + 零头 = 赏出合计 %g" % tot)
chk(W(d)["turn"] == t0, "多赏之后回合仍为 %d" % t0)
h, lg = H(d), LOG(d); rc, out, _ = T(d, "act", "--type", "赏赐", "--target", "秦惊鸿", "--amount", "9999")
chk(rc == 3 and "不足" in out and H(d) == h and LOG(d) == lg, "只记账下不足：rc=3、不写档、不记起居注")
rc, out, _ = T(d, "act", "--type", "拨款", "--target", "E04", "--amount", "5", "--actor", "秦惊鸿", "--seed", "3")
chk(rc == 0 and W(d)["turn"] == t0 + 1, "advance=0 只管赏赐：拨款照常推进一旬")

# 2 undo：前一步为空旬（testbase last_kind=tick）亦可收回只记账之赏；shang set 亦可收回
d = mk("s2-"); open(os.path.join(d, "log.md"), "w", encoding="utf-8").write(LOG(d).replace("（据：圣谕", "（据：董事会决议")); T(d, "tick", "--slot", "2026-10-25", now="2026-10-25T19:00:00"); w0 = W(d); assert w0["auto"]["last_kind"] == "tick" and nbk(d) >= 1
T(d, "shang", "set", "advance", "0", *BY); chk(W(d)["auto"]["last_kind"] == "shang_set", "shang set 后 last_kind=shang_set")
T(d, "act", "--type", "赏赐", "--target", "顾惜珠", "--amount", "0.003"); w1 = W(d)
rc, out, _ = T(d, "undo"); w = W(d)
chk(rc == 0 and w["turn"] == w0["turn"] and "顾惜珠" not in w["loy"] and not w["shang"]["frac"] and w["auto"]["last_kind"] == "shang_set", "undo 收回只记账之赏（忠、零头一并撤）")
rc, out, _ = T(d, "undo"); w = W(d)
chk(rc == 0 and "shang" not in w and w["auto"]["last_kind"] == "tick", "再 undo 收回 shang set（回到空旬之后原样）")
rc, out, _ = T(d, "undo"); chk(rc == 3 and "空旬不可收回" in out, "第三次 undo：空旬照旧不可收回")

# 3 skip_if_edict：book_skip=1 当日 tick 不空推；=0 照推
for bs, exp in ((1, 0), (0, 1)):
    d = mk("s2-"); L0 = LOG(d).replace("（据：圣谕", "（据：董事会决议"); open(os.path.join(d, "log.md"), "w", encoding="utf-8").write(L0)
    T(d, "shang", "set", "advance", "0", "--by", "试"); T(d, "shang", "set", "book_skip", str(bs), "--by", "试"); t1 = W(d)["turn"]
    T(d, "act", "--type", "赏赐", "--target", "顾惜珠", "--amount", "0.003", now="2026-10-25T10:00:00")
    rc, out, _ = T(d, "tick", "--slot", "2026-10-25", now="2026-10-25T19:00:00")
    chk(rc == 0 and W(d)["turn"] == t1 + exp, "book_skip=%d：今日只记账之赏后 19:00 tick %s" % (bs, "不空推" if not exp else "照推"))
# slots 节奏
d = mk("s2-"); L0 = LOG(d).replace("（据：圣谕", "（据：董事会决议"); open(os.path.join(d, "log.md"), "w", encoding="utf-8").write(L0)
setw(d, lambda w: w["auto"]["cfg"].update(cadence="slots", tick_slots=["早", "12:00", "19:00"]))
T(d, "tick", "--slot", "2026-10-25@12:00", now="2026-10-25T12:00:00"); t1 = W(d)["turn"]
T(d, "shang", "set", "advance", "0", "--by", "试", now="2026-10-25T12:30:00")
T(d, "act", "--type", "赏赐", "--target", "顾惜珠", "--amount", "0.003", now="2026-10-25T13:00:00")
rc, out, _ = T(d, "tick", "--slot", "2026-10-25@19:00", now="2026-10-25T19:00:00")
chk(rc == 0 and W(d)["turn"] == t1 and "本槽已奉旨推进" in out, "slots：12:00 tick 后只记账之赏 → 19:00 槽不空推")
rc, out, _ = T(d, "tick", "--slot", "2026-10-26@早", now="2026-10-26T07:00:00"); chk(W(d)["turn"] == t1 + 1, "次槽照推")

# 4 play：只记账不调模型、不写旬报
d = mk("s2-"); T(d, "shang", "set", "advance", "0", *BY); t0 = W(d)["turn"]
rc, out, _ = T(d, "play", "赏顾惜珠三十两", "--json", env=FAKE); o = J(out)
chk(rc == 0 and o["命令"]["解析"] == "本地·赏赐" and o["usage_total"]["calls"] == 0 and o["旬报来源"] == "本地·只记账" and W(d)["turn"] == t0, "play「赏顾惜珠三十两」：本地解析、0 次模型调用、只记账、回合不动")
chk("只记账，不推进旬" in o["旬报"] and "顾惜珠忠" in o["旬报"], "play 回报：" + o["旬报"].replace("\n", " / ")[:90])
rc, out, _ = T(d, "play", "赏秦惊鸿二万两"); chk(rc == 0 and "议：厚赏" in out and "唤醒谁: 无" in out, "play 文本回报含厚赏之议")
print("S2 全部通过" if OK[0] else "S2 有失败"); sys.exit(0 if OK[0] else 1)
