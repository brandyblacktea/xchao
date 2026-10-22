"""四例原语（O1/O2/O4 共用）。"""
LIVE = __import__("os").environ.get("XCHAO_TEST_BASE", "/workspace/xchao-sim-archive/20261022-120810")  # 线上 12:08 已开 auto，测试以 A 上线前快照为底
A = lambda *ops, actor="顾惜珠", **kw: dict({"title": "测", "actor": actor, "ops": list(ops)}, **kw)
adj = lambda k, d, t="小": {"op": "adj", "key": k, "dir": d, "tier": t}
EX = {
 "开海": A({"op": "project", "name": "市舶司", "kind": "工程", "tier": "中"},
          {"op": "decree", "name": "开海通商", "tier": "中", "per": [adj("税:浙江", "+"), adj("倭寇", "+")]},
          {"op": "favor", "who": "内阁", "dir": "-", "tier": "小"}, {"op": "favor", "who": "司礼监", "dir": "+", "tier": "小"}),
 "选秀": A({"op": "project", "name": "选秀", "kind": "礼仪", "tier": "小", "done": [adj("势:内廷", "+")]}, {"op": "spend", "src": "内帑", "amt": None},
          adj("民心:北直隶", "-"), {"op": "story"}, actor="柳如烟"),
 "修宫殿": A({"op": "project", "name": "三大殿", "kind": "工程", "tier": "大", "done": [adj("势:内廷", "+", "中"), adj("民心:全国", "-")],
            "per": [adj("民心:北直隶", "-")]}, {"op": "favor", "who": "内阁", "dir": "-", "tier": "小"}, actor="陆璇玑"),
 "迁都": A({"op": "project", "name": "迁都南京", "kind": "新政", "tier": "极", "done": [adj("税:北直隶", "-", "大")], "per": [adj("民心:北直隶", "-")]},
          {"op": "decree", "name": "迁都在途", "tier": "极", "per": [adj("北虏", "+")]}, {"op": "favor", "who": "内阁", "dir": "-", "tier": "中"}, actor="沈清漪"),
}
