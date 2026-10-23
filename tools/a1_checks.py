"""A1 auto on/off、tick、锁、槽号幂等、ticks.jsonl、模板旬报、空旬不可收回、参数 set --by。"""
import os, sys, json, subprocess, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from z_common import *
_mk = mk
def mk(prefix="z-", abm=True):
    """底本 R1 有 18:27 圣谕（zh on）条目；edict_by_prefixes 上线后它会让「当天已下旨」顶掉本检查的空推（行为本当如此，见 e1_checks）。本检查测 tick 机制，故把底本该条出处改作董事会决议。"""
    d = _mk(prefix, abm); f = os.path.join(d, "log.md")
    open(f, "w", encoding="utf-8").write(open(f, encoding="utf-8").read().replace("（据：圣谕", "（据：董事会决议"))
    return d
NOPI = {"XCHAO_PI": "/bin/false"}
def T(d, *a): return cli(d, *a, env=NOPI)
def lines(d, f): p = os.path.join(d, f); return open(p, encoding="utf-8").read().splitlines() if os.path.exists(p) else []
d = mk("a1-"); h0 = H(d)
rc, out, _ = T(d, "tick"); chk(rc == 3 and H(d) == h0 and not os.path.exists(os.path.join(d, "ticks.jsonl")), "auto 关时 tick → 3「自动推进未开」，不写档")
rc, out, _ = T(d, "auto", "on"); chk(rc == 3 and H(d) == h0, "auto on 不带 --by → 拒")
rc, out, _ = T(d, "auto", "on", "--by", "圣裁 2026-10-22 10:50"); w = W(d)
chk(rc == 0 and w["auto"]["cfg"]["xun_per_tick"] == 1 and w["auto"]["cfg"]["time"] == "19:00" and w["turn"] == 0, "auto on：六条初值入档（每天一旬、19:00（12:08 改）），不推进")
C = w["auto"]["cfg"]
chk((C["wake_per_xun"], C["wake_per_day"], C["duty_item"], C["duty_xun_org"], C["duty_month"], C["duty_tc_floor"], C["liuzhong_turns"]) == (2, 3, 10.0, 10.0, 50.0, 100.0, 2), "叫醒 2/旬 3/天；便宜行事 10/10/50、太仓<100停；留中 2 旬")
chk("据：圣裁 2026-10-22 10:50" in lines(d, "log.md")[-1], "开关记 log 带出处")
rc, out, _ = T(d, "tick", "--slot", "2026-10-22"); w = W(d)
chk(rc == 0 and w["turn"] == 1 and out.strip().splitlines()[-1].startswith("唤醒谁:") and len(out.strip().splitlines()) <= 9, "tick 推一旬：旬报 ≤8 行 + 唤醒谁 行（不调模型）")
chk("空旬（槽 2026-10-22）" in lines(d, "log.md")[-1], "log 记「空旬（槽…）」")
h1 = H(d); rc, out2, _ = T(d, "tick", "--slot", "2026-10-22"); chk(rc == 0 and H(d) == h1 and "已办过" in out2, "同槽重跑：返回 0、印上次结果、不写档")
rc, out, _ = T(d, "undo"); chk(rc == 3 and H(d) == h1 and "空旬不可收回" in out, "undo 不撤空旬（退出码 3）")
rc, out, _ = T(d, "play", "收回成命"); chk(rc == 3 and H(d) == h1 and "空旬不可收回" in out, "play「收回成命」→ 天时已过，空旬不可收回")
# 当天下过旨 → tick 不空推
rc, out, _ = T(d, "act", "--type", "查案", "--target", "E01", "--actor", "温若兰"); t2 = W(d)["turn"]
de = mk("a1e-"); T(de, "auto", "on", "--by", "x"); T(de, "act", "--type", "查案", "--target", "E01", "--actor", "温若兰"); te = W(de)["turn"]
rc, oute, _ = T(de, "tick", "--slot", W(de)["auto"]["last_adv"]["date"]); chk(rc == 0 and W(de)["turn"] == te and "不再空推" in oute, "当天已奉旨推进 → tick 不空推（记「已由旨意推进」）")
rc, oute, _ = T(de, "tick", "--slot", W(de)["auto"]["last_adv"]["date"]); chk(rc == 0 and W(de)["turn"] == te and "已办过" in oute, "同日再 tick：已办过")
rc, out, _ = T(d, "undo"); chk(rc == 0 and W(d)["turn"] == t2 - 1, "旨意那一旬照常可 undo")
rc, out, _ = T(d, "undo", "--force"); chk(rc == 0 and W(d)["turn"] == 0, "undo --force 才撤空旬")
# 参数
rc, out, _ = T(d, "auto", "set", "wake_per_day", "99", "--by", "x"); chk(rc == 3, "超范围参数拒")
rc, out, _ = T(d, "auto", "set", "nosuch", "1", "--by", "x"); chk(rc == 3, "无此参数拒")
rc, out, _ = T(d, "auto", "set", "time", "25:00", "--by", "x"); chk(rc == 3, "时刻格式拒")
rc, out, _ = T(d, "auto", "set", "xun_per_tick", "3", "--by", "圣裁 R2 试行"); w = W(d)
chk(rc == 0 and w["auto"]["cfg"]["xun_per_tick"] == 3 and w["auto"]["cfg_log"][-1]["by"] == "圣裁 R2 试行" and "据：圣裁 R2 试行" in lines(d, "log.md")[-1], "auto set 改节奏：记 cfg_log 与 log")
t0 = W(d)["turn"]; rc, out, _ = T(d, "tick", "--slot", "2026-10-25"); chk(rc == 0 and W(d)["turn"] == t0 + 3 and ("空推3旬，R%d→R%d" % (t0, t0 + 3)) in out, "xun_per_tick=3：一槽推三旬（合为一份月报）")
T(d, "auto", "set", "xun_per_tick", "1", "--by", "复原"); T(d, "auto", "set", "every_days", "2", "--by", "R3 试行")
import datetime
odd = next(x for x in ("2026-10-27", "2026-10-28") if datetime.date.fromisoformat(x).toordinal() % 2)
t0 = W(d)["turn"]; rc, out, _ = T(d, "tick", "--slot", odd); chk(rc == 0 and W(d)["turn"] == t0 and "非推进日" in out, "every_days=2：非推进日不推")
T(d, "auto", "set", "every_days", "1", "--by", "复原")
t0 = W(d)["turn"]; rc, out, _ = T(d, "tick", "--slot", "2026-11-05"); tk = [json.loads(l) for l in lines(d, "ticks.jsonl")]
chk(W(d)["turn"] == t0 + 1 and sum(1 for x in tk if x["r"] == "缺") >= 5, "漏槽不连补：只推 1 旬，漏掉的记「缺」（%d 个）" % sum(1 for x in tk if x["r"] == "缺"))
# 锁
code = "import fcntl,os,time;fd=os.open(%r,os.O_CREAT|os.O_RDWR);fcntl.flock(fd,fcntl.LOCK_EX);print('L',flush=True);time.sleep(4)" % os.path.join(d, ".auto.lock")
T(d, "auto", "set", "lock_wait", "1", "--by", "测试")
p = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE, text=True); p.stdout.readline()
h2 = H(d); rc, out, _ = T(d, "tick", "--slot", "2026-11-06"); chk(rc == 4 and H(d) == h2 and "锁" in out, "锁被占：等 lock_wait 秒后退出码 4，不写档")
rc, out, _ = T(d, "act", "--type", "查案", "--target", "E01", "--actor", "温若兰"); chk(rc == 4 and H(d) == h2, "auto 开时 act 也持锁（被占则 4，不写档）")
p.wait(); rc, out, _ = T(d, "tick", "--slot", "2026-11-06"); chk(rc == 0, "锁放后照常推进")
# 确定性
a, b = mk("a1x-"), mk("a1y-")
for x in (a, b): T(x, "auto", "on", "--by", "x"); T(x, "tick", "--slot", "2026-10-22"); T(x, "tick", "--slot", "2026-10-23")
def strip_t(w):
    w["auto"]["last_adv"].pop("at", None); [x.pop("at", None) for x in w["auto"]["cfg_log"]]; return w
chk(strip_t(W(a)) == strip_t(W(b)) and H(a, "abm_state.npz") == H(b, "abm_state.npz"), "同槽同档：结果相同（除记时字段；种子 seed|turn|tick|slot）")
# 开关往返
d2 = mk("a1b-"); h = H(d2); T(d2, "auto", "on", "--by", "x"); T(d2, "auto", "set", "wake_per_day", "2", "--by", "x")
T(d2, "auto", "off", "--by", "x"); w = W(d2); chk("auto" not in w and w["auto_saved"]["cfg"]["wake_per_day"] == 2, "auto off：设定存于 auto_saved")
rc, out, _ = T(d2, "tick"); chk(rc == 3, "关后 tick 拒")
T(d2, "auto", "on", "--by", "x"); chk(W(d2)["auto"]["cfg"]["wake_per_day"] == 2, "auto on 复原旧设")
for _ in range(4): T(d2, "undo")
chk(H(d2) == h, "undo 往返回到原档（auto 开关/参数可撤）")
# 旧命令不导入 auto
code = "import sys,io,contextlib,runpy; sys.argv=['sim.py','status']; sys.path.insert(0,%r)\nwith contextlib.redirect_stdout(io.StringIO()): runpy.run_path(%r, run_name='__main__')\nprint('auto' in sys.modules)" % (d2, os.path.join(d2, "sim.py"))
d3 = mk("a1c-"); r = subprocess.run([sys.executable, "-c", code.replace(d2, d3)], capture_output=True, text=True, cwd=d3); chk(r.stdout.strip() == "False", "auto 关时 status 不导入 auto.py")
print("A1 检查：" + ("通过" if OK[0] else "失败"))
