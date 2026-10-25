#!/bin/bash
# 募乡兵 试验：在 live 存档的副本上跑（不写 live；不调模型：XCHAO_PI=/bin/false，play 只走本地解析+模板旬报）
set -u
DEV=$(cd "$(dirname "$0")/.." && pwd); LIVE=${LIVE:-/workspace/xchao-sim}; T=${T:-/tmp/xb_trial}
rm -rf "$T"; cp -a "$LIVE" "$T"; rm -rf "$T/.git"; cp "$DEV"/*.py "$T/"; cd "$T"
export XCHAO_PI=/bin/false
s(){ python3 sim.py status | grep -E "^太仓|乡兵|倭寇|^兵："; }
echo "== 0 试验前"; s
echo "== 1 play「募浙江乡兵三万」（本地解析）"; XCHAO_NOW=2026-10-25T09:00:00 python3 sim.py play "募浙江乡兵三万"; tail -1 log.md; s
echo "== 2 tick 12:00（当槽已有旨 → 不空推）"; XCHAO_NOW=2026-10-25T12:00:00 python3 sim.py tick --slot 12:00 --text | head -2
echo "== 3 tick 19:00（空推 3 旬：饷、练）"; XCHAO_NOW=2026-10-25T19:00:00 python3 sim.py tick --slot 19:00 --text | sed -n 1,3p; s
echo "== 4 练未成即出兵 → 拒"; XCHAO_NOW=2026-10-25T20:00:00 python3 sim.py act --type 出兵 --target 倭寇 --troops 3 --amount 6 --actor 秦惊鸿 --from 乡兵:浙江 --text; echo "rc=$?"
echo "== 5 tick 次日早（再 3 旬 → 练成）"; XCHAO_NOW=2026-10-26T07:00:00 python3 sim.py tick --slot 早 --text | sed -n 1,4p; s
cp world.json /tmp/xb_trial_ready.json
echo "== 6 play「以浙江乡兵三万剿倭，拨行粮三万两」→ 出兵 --from 乡兵:浙江"; XCHAO_NOW=2026-10-26T09:00:00 python3 sim.py play "以浙江乡兵三万剿倭，拨行粮三万两"; tail -1 log.md; s
echo "== 7 缺饷：副本里人为把太仓设为 −10 万两（已亏空），tick"; python3 - <<'PY'
import json; w = json.load(open("world.json")); w["tc"] = -10.0; json.dump(w, open("world.json", "w"), ensure_ascii=False, indent=1)
PY
XCHAO_NOW=2026-10-26T19:00:00 python3 sim.py tick --slot 19:00 --text | head -1; XCHAO_NOW=2026-10-27T07:00:00 python3 sim.py tick --slot 早 --text | sed -n 1,4p; grep -o "太仓不足[^；]*" log.md ticks.jsonl | head -3; s
echo "== 8 遣散 0.5 万（不推进；undo 可收回）"; python3 sim.py xiang disband 浙江 0.5 --by "试验" ; s; python3 sim.py undo | head -2; s
