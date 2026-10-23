#!/usr/bin/env python3
"""E1 检查（不调模型）：skip_if_edict 也算 --by 出处为 圣谕/圣裁/旨 的条目（edict_by_prefixes）；董事会决议不算。
复现线上 2026-10-23：底本 R1（18:27 圣谕 zh on + 董事会决议 zh 条目，均记 R1）→ 19:00 tick 应不空推。"""
import os, sys, json
os.environ.setdefault("XCHAO_TEST_BASE", "/workspace/xchao-sim-testbase/20261023-live-R1")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from z_common import *
NOPI = {"XCHAO_PI": "/bin/false"}
def T(d, *a, now=None): return cli(d, *a, env=dict(NOPI, **({"XCHAO_NOW": now} if now else {})))
def setw(d, f):
    w = W(d); f(w); json.dump(w, open(os.path.join(d, "world.json"), "w", encoding="utf-8"), ensure_ascii=False)
# 1 线上复现：底本即 19:00 前状态
d = mk("e1-"); t0 = W(d)["turn"]
rc, out, _ = T(d, "tick", "--slot", "2026-10-23", now="2026-10-23T19:00:00")
chk(rc == 0 and W(d)["turn"] == t0 and "上次推进后有旨" in out and "圣谕" in out, "线上复现：18:27 圣谕 zh on（R1）后 19:00 tick 不空推")
rec = [json.loads(l) for l in open(os.path.join(d, "ticks.jsonl"))][-1]
chk(rec["r"] == "已由旨意推进" and rec.get("log_n") and "圣谕" in rec.get("by", ""), "tick 记录带 log_n/by")
rc, out, _ = T(d, "tick", "--slot", "2026-10-24", now="2026-10-24T19:00:00")
chk(rc == 0 and W(d)["turn"] == t0 + 1, "次日无新旨：照常推进（一道旨只顶一槽）")
rc, out, _ = T(d, "tick", "--slot", "2026-10-24", now="2026-10-24T19:05:00"); chk(W(d)["turn"] == t0 + 1 and "已办过" in out, "同槽不重推")
# 2 只有董事会决议：照推
d = mk("e1-"); L = open(os.path.join(d, "log.md"), encoding="utf-8").read().replace("（据：圣谕 2026-10-23 18:27", "（据：董事会决议 2026-10-23 18:27")
open(os.path.join(d, "log.md"), "w", encoding="utf-8").write(L)
rc, out, _ = T(d, "tick", "--slot", "2026-10-23", now="2026-10-23T19:00:00"); chk(W(d)["turn"] == t0 + 1, "只有董事会决议（奉旨字样在后）：不算旨，照推")
# 3 参数：空表=旧行为；董事会不准入表；自动推进参数改动不算
d = mk("e1-")
rc, out, _ = T(d, "auto", "set", "edict_by_prefixes", "董事会决议", "--by", "试"); chk(rc != 0, "董事会决议不准入 edict_by_prefixes")
rc, out, _ = T(d, "auto", "set", "edict_by_prefixes", "", "--by", "试"); chk(rc == 0 and W(d)["auto"]["cfg"]["edict_by_prefixes"] == [], "可设空表")
rc, out, _ = T(d, "tick", "--slot", "2026-10-23", now="2026-10-23T19:00:00"); chk(W(d)["turn"] == t0 + 1, "空表：只算 act/open（旧行为），照推")
d = mk("e1-"); L = open(os.path.join(d, "log.md"), encoding="utf-8").read().replace("（据：圣谕 2026-10-23 18:27", "（据：董事会决议 x")
open(os.path.join(d, "log.md"), "w", encoding="utf-8").write(L)
T(d, "auto", "set", "wake_per_xun", "2", "--by", "圣裁 试"); rc, out, _ = T(d, "tick", "--slot", "2026-10-23", now="2026-10-23T19:00:00")
chk(W(d)["turn"] == t0 + 1, "自动推进参数改动（据 圣裁）不算旨，照推")
# 4 三槽：早上圣谕 → 12:00 不推、19:00 推
d = mk("e1-"); L = open(os.path.join(d, "log.md"), encoding="utf-8").read().replace("（据：圣谕 2026-10-23 18:27", "（据：董事会决议 x")
open(os.path.join(d, "log.md"), "w", encoding="utf-8").write(L)
T(d, "auto", "preset", "tri", "--by", "试"); T(d, "tick", "--slot", "2026-10-24@早", now="2026-10-24T07:30:00"); t1 = W(d)["turn"]
T(d, "zh", "inject", "5", "--by", "圣谕 2026-10-24 10:00：再注资")
rc, out, _ = T(d, "tick", "--slot", "2026-10-24@12:00", now="2026-10-24T12:00:00"); chk(W(d)["turn"] == t1 and "圣谕" in out, "三槽：早后有圣谕 → 12:00 不空推")
rc, out, _ = T(d, "tick", "--slot", "2026-10-24@19:00", now="2026-10-24T19:00:00"); chk(W(d)["turn"] == t1 + 3, "三槽：其后无新旨 → 19:00 照推一月")
# 5 期约账条目（qi add/extend --by 圣裁）不算旨
d = mk("e1-"); L = open(os.path.join(d, "log.md"), encoding="utf-8").read().replace("（据：圣谕", "（据：董事会决议")
open(os.path.join(d, "log.md"), "w", encoding="utf-8").write(L)
T(d, "qi", "add", "--who", "苏婉诗", "--what", "试", "--due", "2月", "--by", "圣裁 试"); T(d, "qi", "extend", "C01", "--due", "3月", "--by", "圣裁 试")
T(d, "qi", "done", "C01", "--who", "苏婉诗", "--text", "交")
rc, out, _ = T(d, "tick", "--slot", "2026-10-23", now="2026-10-23T19:00:00"); chk(W(d)["turn"] == t0 + 1, "qi add/extend/done（据 圣裁）不算旨，照推")
print("E1：" + ("通过" if OK[0] else "未通过")); sys.exit(0 if OK[0] else 1)
