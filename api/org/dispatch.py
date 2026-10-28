"""事件抽取与投递解析的 Python 接缝（P1b-2 工单 §7）。**不改十个冻结引擎文件。**

## 这个模块存在的理由

工单要求「选取至少一个引擎本来就会产生的事件，记录事件来源、路由配置、
组织/岗位/人物/任职引用和最终收件记录」。也就是**投递必须接在真事件上**，
不能只用「天象」这种引擎永远不产生的字符串走通就算完。

事件是 `auto.extract(sim, w, res)` 从结算结果里抽出来的（`auto.py:176`），
其中 `EV_NAME` 把引擎的七类随机事件映射成 `灾/虏/倭/党/贪/逆/丰`
（`sim.py:749 random_event`），`NOTE_RX` 认在办事项的注文。
**这份映射规则不能抄到 TS 里**——抄一份就是两个真相，引擎一改就对不上。

所以本模块只做**抽取**这一件事，把它原样交出：

    {"code":0, "events":[{"kind":"灾","key":"灾·浙江","text":"…","prov":"浙江"}]}

收件人怎么定（组织 ID → 岗位 ID → 当前有效任职者）在 TS 侧做，
因为那是本期新建立的组织权威（`org_ext`），引擎里没有。

## 为什么还需要 `route_of`

「某个事件该走哪条路由」是数据，不是规则：`w["auto"]["route"]` 覆盖
`auto.ROUTE0`（`auto.py:57`）。旧档的 `route` 表可能缺新事件类，
`auto.route` 里的兜底是「期约类取初值」，这条口径也在这里复制一次，
免得 TS 自己发明一套 merge 规则。
"""

from __future__ import annotations

import json
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
_APP = os.path.dirname(os.path.dirname(_HERE))
if _APP not in sys.path:
    sys.path.insert(0, _APP)

import sim as engine  # noqa: E402
import auto as auto_engine  # noqa: E402  只用它的 extract / ROUTE0，不改它


def op_extract(payload: dict) -> dict:
    """从一份结算结果里抽事件。`res` 就是 `sim.py event`/`tick --json` 的那份 JSON。"""
    w = payload.get("world")
    res = payload.get("res")
    if not isinstance(w, dict):
        return {"code": 2, "stderr": "world 必须是对象"}
    if not isinstance(res, dict):
        return {"code": 2, "stderr": "res 必须是对象"}
    try:
        events = auto_engine.extract(engine, w, res)
    except Exception as exc:  # 引擎的抽取假定 res 形状；形状不对要如实报，不猜
        return {"code": 3, "stderr": "抽取事件失败：%s" % exc}
    return {"code": 0, "stderr": "", "events": events}


def op_route_of(payload: dict) -> dict:
    """某事件类的路由配置（存档覆盖优先，缺则取 `ROUTE0` 初值）。

    与 `auto.route`（`auto.py:239`）同一口径：

        rt = A["route"].get(kind) or (ROUTE0.get(kind) if kind.startswith("期") else None)

    返回 `{"code":0,"route":null}` 表示「该类没有路由」——不是错误，
    调用方据此跳过（引擎也是跳过）。
    """
    w = payload.get("world")
    kind = payload.get("kind")
    if not isinstance(w, dict) or not isinstance(kind, str):
        return {"code": 2, "stderr": "须给 world 与 kind"}
    A = w.get("auto") or {}
    rt = (A.get("route") or {}).get(kind)
    if rt is None and kind.startswith("期"):
        rt = auto_engine.ROUTE0.get(kind)
    return {"code": 0, "stderr": "", "route": rt}


def op(payload: dict) -> dict:
    kind = payload.get("org_op")
    if kind == "extract":
        return op_extract(payload)
    if kind == "route_of":
        return op_route_of(payload)
    return {"code": 2, "stderr": "未知的 org_op：%r" % (kind,)}


if __name__ == "__main__":  # 便于本地手跑：echo '{"org_op":...}' | python3 api/org/dispatch.py
    print(json.dumps(op(json.loads(sys.stdin.read())), ensure_ascii=False))
