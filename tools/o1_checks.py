"""O1 检查（不调模型、不结算）：原语校验、价目、价值守恒（折/拒）、卡数、DC、世外词。"""
import sys, os, json
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import sim, openedict as om
ok = True
def chk(c, m):
    global ok; ok &= bool(c); print(("✓ " if c else "✗ ") + m)
W = sim.INIT()
def run(plan, edict="", w=None):
    w = w or W
    try:
        P = om.validate(sim, w, plan, edict); om.cards(w, P); pr = om.price(sim, w, P); return "ok", P, pr
    except om.OpenError as e: return "rej", str(e), None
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
for n, p in EX.items():
    r, P, pr = run(p, n)
    chk(r == "ok", "%s 通过：%s" % (n, P if r != "ok" else "DC%d 代价%.0f 收益%.0f 折%s 首付%s 档%s" % (pr["dc"], pr["cost"], pr["benefit"], pr["factor"], pr["pays"], om.TIERS[P["tier"]])))
r, P, pr = run(EX["开海"], "开海"); chk(pr["dc"] == 16, "开海 DC=16（12+中2+伤内阁2；足额另 +2 进修正）")
r, P, pr = run(EX["迁都"], "迁都"); chk(P["tier"] == 3 and pr["dc"] == 20, "迁都 极档、DC 封顶 20")
BAD = [
 ("点石成金", A(adj("民心:全国", "+")), "点石成金"),
 ("直加太仓", A(adj("太仓", "+", "大")), ""),
 ("直加内帑", A(adj("内帑", "+")), ""),
 ("加兵", A(adj("兵", "+")), ""),
 ("凭空加人口", A(adj("人口:浙江", "+")), ""),
 ("凭空加存粮", A(adj("存粮:宣大", "+")), ""),
 ("白得民心", A(adj("民心:全国", "+", "大")), "朕欲天下归心"),
 ("白降党争", A(adj("党争", "-", "大")), ""),
 ("超卡数5条", A(*[adj("民心:浙江", "-")] * 5), ""),
 ("坏档位", A(adj("民心:浙江", "+", "超大")), ""),
 ("坏省名", A(adj("民心:倭国", "-")), ""),
 ("坏派系", A({"op": "favor", "who": "东厂", "dir": "+", "tier": "小"}), ""),
 ("坏主办", A(adj("民心:浙江", "-"), actor="张三"), ""),
 ("模型自定钱数", A({"op": "spend", "src": "太仓", "amt": 50}, adj("民心:浙江", "+")), "赏浙江百姓"),
 ("reject 原语", A({"op": "reject", "why": "含糊"}), ""),
 ("空方案", A(), ""),
 ("政令无效果", A({"op": "decree", "name": "y", "tier": "小", "per": []}), ""),
]
for n, p, ed in BAD:
    r, m, _ = run(p, ed); chk(r == "rej", "拒：%s — %s" % (n, m))
r, P, pr = run(A({"op": "project", "name": "炼丹", "tier": "中"}), "朕欲炼丹求仙，求长生"); chk(r == "ok" and P.get("shiwai") == "长生" and pr["cost"] > 0, "世外（求长生）→ 只标注「世外」、照价计代价，不驳（皇上 10/22 10:30）")
r, P, pr = run(A({"op": "project", "name": "x", "tier": "小", "per": [adj("民心:浙江", "+")]}), "x"); chk(r == "ok" and not P["projects"][0]["per"] and P["dropped"], "在建期写收益 → 删去该项并记「不行之项」")
# 有代价 → 折
r, P, pr = run(A({"op": "spend", "src": "太仓", "amt": 5}, adj("民心:全国", "+", "大")), "发银5万两犒赏天下"); chk(r == "ok" and pr["factor"] < 1, "有代价而收益过大 → 折 %s" % (pr and pr["factor"]))
r, P, pr = run(A({"op": "spend", "src": "太仓", "amt": 50}, adj("民心:全国", "+", "小")), "发银50万两"); chk(r == "ok" and pr["factor"] == 1, "代价足 → 不折")
r, P, pr = run(A(adj("民心:浙江", "+"), adj("势:内阁", "-", "中")), "安抚浙江"); chk(r == "ok" and pr["dc"] == 16, "以派系不满为代价可行，伤派系 DC+2 → %s" % (pr and pr["dc"]))
# 同 key 限幅
r, P, pr = run(A({"op": "spend", "src": "太仓", "amt": 100}, adj("民心:浙江", "+", "极"), adj("民心:浙江", "+", "极")), "发银100万两"); chk(P["adj"]["min:浙江"] == 8, "同 key 单旨限幅 8")
# 递减
w = sim.INIT(); p = A({"op": "spend", "src": "太仓", "amt": 50}, adj("民心:全国", "+", "小"))
P = om.validate(sim, w, p, "50"); pr0 = om.price(sim, w, P); w["openh"] = [{"sig": pr0["sig"], "turn": 0}]; w["turn"] = 2
pr1 = om.price(sim, w, P); chk(pr1["factor"] == 0.5 and pr1["dc"] == pr0["dc"] + 2, "6 旬内重复：效果减半、DC+2")
w["turn"] = 7; chk(om.price(sim, w, P)["factor"] == 1, "6 旬后不再递减")
# 卡数
w = sim.INIT()
for i in range(3): w["active"].append({"id": "X%d" % i, "t": "工%d" % i, "k": "project", "src": "open", "p": 0, "due": 5})
r, m, _ = run(EX["选秀"], "选秀", w); chk(r == "rej" and "至多 3" in m, "开放事项满 3 件 → 拒：%s" % m)
w = sim.INIT()
for i in range(2): w["active"].append({"id": "Y%d" % i, "t": "令%d" % i, "k": "decree", "src": "open", "p": 0, "due": 5})
r, m, _ = run(EX["开海"], "开海", w); chk(r == "rej" and "至多 2" in m, "开放政令满 2 项 → 拒")
# 规范化一致
chk(om.cache_key("朕欲开海禁，许浙闽通商。") == om.cache_key("开放海禁 许浙闽通商"), "规范化：同旨异写同键")
chk(om.cache_key("迁都南京") != om.cache_key("迁都西安"), "不同旨意不同键")
print("O1 检查：%s" % ("通过" if ok else "失败")); sys.exit(0 if ok else 1)
