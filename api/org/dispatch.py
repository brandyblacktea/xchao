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

import gzip
import hmac
import json
import os
import subprocess
import sys
from http.server import BaseHTTPRequestHandler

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


# ---------------- Vercel Python 函数入口 ----------------
# `engine-events.ts` 在 http 模式 POST /api/org/dispatch；只导出 `op()` 不是
# 可部署函数。门禁/JSON/gzip/错误码口径与 `api/engine/index.py` 一致。

class handler(BaseHTTPRequestHandler):  # noqa: N801   Vercel 认这个类名
    protocol_version = "HTTP/1.1"

    def _authorized(self) -> bool:
        expected = os.environ.get("ENGINE_TOKEN", "")
        if not expected:
            # 没配 token：线上 fail closed，本地（非 Vercel）放行
            return not os.environ.get("VERCEL")
        got = self.headers.get("authorization", "")
        return hmac.compare_digest(got.encode("utf-8"), ("Bearer " + expected).encode("utf-8"))

    def _send(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers = [("Content-Type", "application/json; charset=utf-8")]
        if len(body) > 1024 and "gzip" in (self.headers.get("accept-encoding") or ""):
            body = gzip.compress(body, 6)
            headers.append(("Content-Encoding", "gzip"))
        self.send_response(status)
        for k, v in headers:
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        if not self._authorized():
            self._send(401, {"error": "unauthorized"})
            return
        self._send(200, {"ok": True, "module": "dispatch"})

    def do_POST(self) -> None:  # noqa: N802
        if not self._authorized():
            self._send(401, {"error": "unauthorized"})
            return
        raw = self.rfile.read(int(self.headers.get("content-length") or 0))
        if (self.headers.get("content-encoding") or "").lower() == "gzip":
            raw = gzip.decompress(raw)
        try:
            payload = json.loads(raw.decode("utf-8"))
        except Exception as exc:  # noqa: BLE001
            self._send(400, {"error": "请求不是合法 JSON：%r" % (exc,)})
            return

        artifact_id = payload.get("artifactId")
        if artifact_id:
            try:
                import manifest as engine_manifest  # noqa: PLC0415
                art, artifact_dir = engine_manifest.resolve_artifact_dir(artifact_id, _APP)
                if artifact_dir != _APP:
                    target_script = os.path.join(artifact_dir, "api", "org", "dispatch.py")
                    proc = subprocess.run(
                        [sys.executable, target_script],
                        input=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                        capture_output=True,
                        env=engine_manifest.build_engine_env(artifact_dir),
                        cwd=artifact_dir,
                        timeout=60,
                    )
                    res = json.loads(proc.stdout.decode("utf-8", "replace"))
                    self._send(200, {"ok": True, **res})
                    return
            except Exception as exc:  # noqa: BLE001
                self._send(500, {"error": "跨制品子进程分派失败：%r" % (exc,)})
                return

        self._send(200, {"ok": True, **op(payload)})


if __name__ == "__main__":
    # 便于本地手跑：echo '{"org_op":...}' | python3 api/org/dispatch.py
    # 或直接起 HTTP 服务（本地开发/测试用）。
    import select

    if not sys.stdin.isatty() and select.select([sys.stdin], [], [], 0)[0]:
        print(json.dumps(op(json.loads(sys.stdin.read())), ensure_ascii=False))
    else:
        from http.server import ThreadingHTTPServer

        port = int(os.environ.get("ORG_HTTP_PORT", "8789"))
        print("dispatch listening on http://127.0.0.1:%d" % port, flush=True)
        ThreadingHTTPServer(("127.0.0.1", port), handler).serve_forever()
