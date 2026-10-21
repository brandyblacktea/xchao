你是游戏数值系统审稿人。下面是一个回合制朝代模拟账本（Python）的 P4「平衡开关」改动片段：w.get("bal") 为真时才走新规则，关时须与旧行为逐字节一致。只看这些代码，不要调用任何工具，不要长篇推演。
请找出：(1) 真实 bug（bal 关时行为被改变、索引/列表在遍历中被修改、单位错误、无限增长、重复计扣）；(2) 平衡上明显的漏洞（可被玩家刷、或必然崩溃）。
输出：最多 8 条，每条一行「[bug|平衡] 位置：问题 → 建议」，没有就写「无」。总字数 ≤600。

```python
def settle(w, dice, notes):
    _, month = date_of(w["turn"])
    ab = abm_step(w, notes) if w.get("abm") else None  # ABM 开启时：先跑一旬社会模拟，得各省完纳系数与民心增量
    if w.get("bal"):  # P4 平衡规则（opt-in）：民心对税入更敏感（55→1.0，30→0.75，0→0.45），危机有痛感
        cf = lambda n: ab["coef"][n] if ab is not None and n in ab["coef"] else (0.45 + w["prov"][n]["min"] / 100.0)
        inc = sum(p["tax"] * cf(n) for n, p in w["prov"].items() if not (n == "浙江" and w["flags"].get("wo"))) / 36.0
        if w["flags"].get("wo"): inc += w["prov"]["浙江"]["tax"] * 0.9 * cf("浙江") / 36.0
    elif ab is None:
        inc = sum(p["tax"] * (0.7 + p["min"] / 200.0) for n, p in w["prov"].items()
                  if not (n == "浙江" and w["flags"].get("wo"))) / 36.0
        if w["flags"].get("wo"): inc += w["prov"]["浙江"]["tax"] * 0.9 * (0.7 + w["prov"]["浙江"]["min"] / 200.0) / 36.0
    else:
        cf = lambda n: ab["coef"][n] if n in ab["coef"] else (0.7 + w["prov"][n]["min"] / 200.0)
        inc = sum(p["tax"] * cf(n) for n, p in w["prov"].items() if not (n == "浙江" and w["flags"].get("wo"))) / 36.0
        if w["flags"].get("wo"): inc += w["prov"]["浙江"]["tax"] * 0.9 * cf("浙江") / 36.0
    ar = w["army"]; troops = ar["jingying"] + ar["xuanda"] + ar["jizhen"] + ar["newarmy"]
    mil = troops * 10 / 36.0
    eff(w, "tc", r1(inc - mil))
    w["acc"]["inc"] = r1(w["acc"]["inc"] + inc); w["acc"]["mil"] = r1(w["acc"]["mil"] + mil)
    for n, p in w["prov"].items():
        if ab is not None and n in ab["dmin"]:  # ABM 省：民心由 ABM 给增量（已封顶），停用向 55 回归
            p["min"] = clamp(p["min"] + ab["dmin"][n]); continue
        if p["min"] > 55: p["min"] -= 1
        elif p["min"] < 55: p["min"] += 1
    if w["dang"] > 50: eff(w, "dang", -1)
    # 时代漂移：嘉靖初北虏渐强，倭寇渐起
    if w["turn"] % 2 == 1: eff(w, "beilu", 1)
    if w["turn"] % 3 == 2: eff(w, "wokou", 1)
    # 旗标
    fl = w["flags"]
    for pv in list(fl.get("zai", {})):
        fl["zai"][pv] -= 1
        if fl["zai"][pv] <= 0:
            if ab is not None and pv in ab["dmin"]: del fl["zai"][pv]; continue  # ABM 省：灾荒只在 ABM 里减产，不再扣 8
            eff(w, "min:" + pv, -8); del fl["zai"][pv]; notes.append(pv + "灾荒未赈，民心再挫")
    if fl.get("raid"):
        fl["raid"] -= 1
        if fl["raid"] <= 0:
            eff(w, "min:宣大", -5); fl.pop("raid"); notes.append("北虏扰边未应，宣大民心 −5")
    if fl.get("wo"):
        fl["wo"] -= 1
        if fl["wo"] <= 0: fl.pop("wo")
    # 在办事项
    nreb = 0
    for e in list(w["active"]):
        if e.get("k") == "rebel" and w.get("bal"):
            nreb += 1; rebel_tick(w, e, ab, notes, nreb); continue
        if e.get("k") == "rebel":
            nreb += 1
            if nreb <= 2 and ab is not None and e.get("src") == "ABM":  # ABM 起事：本三省的民心已在 ABM 里算，只扣其余诸省
                for n in w["prov"]:
                    if n not in ab["dmin"]: eff(w, "min:" + n, -2)
            elif nreb <= 2: eff(w, "minxin", -2)
            e["s"] = clamp(e["s"] + 5); continue
        e["p"] = e.get("p", 0) + e.get("r", 0)
        e["due"] = e.get("due", 0) - 1
        if e["due"] < 0 and e["p"] < 100:
            if e["k"] in ("case", "decide") and e["due"] % 3 == 0: eff(w, "dang", 1)
            if e["due"] == -1: notes.append("%s %s 逾期" % (e["id"], e["t"]))
            if e["due"] <= -6 and e["k"] == "decide" and w.get("bal"):  # P4：待圣裁久悬两月，自行了结（党争、被涉派系坐大）
                w["active"].remove(e); eff(w, "dang", 3)
                if e.get("hits"): eff(w, "fac:" + e["hits"], 3)
                notes.append("%s %s 圣意久悬，不了了之（党争+3）" % (e["id"], e["t"])); continue
            if e["due"] <= -6 and e["k"] in ("case", "project"):
                w["active"].remove(e)
                if e["k"] == "case":
                    eff(w, "dang", 3)
                    if e.get("hits"): eff(w, "fac:" + e["hits"], 3)
                    notes.append("%s %s 久悬不决，不了了之" % (e["id"], e["t"]))
                else:
                    if e.get("fund"): w["acc"]["loss"] = r1(w["acc"]["loss"] + e["fund"])
                    notes.append("%s %s 逾期两月，工程搁置，已拨%.1f万两付诸东流" % (e["id"], e["t"], e.get("fund", 0)))
    if ab is not None: abm_writeback(w, ab, notes)  # ABM：人口外流、民变立案/加势
    close_events(w, notes)
    recompute_minxin(w)
    return {"税入": r1(inc), "军费": r1(mil)}


# ----
def rebel_tick(w, e, ab, notes, rank):
    """P4 平衡规则下的叛乱一旬（rank=本旬第几件叛乱，只有前两件扣民心/耗军费，同旧例）：
    省内民变扣本省民心 1；本省民心 <40 则坐大（势+5），≥40 则渐衰（势−5）；宗藩/边将之乱扣全国民心 1，全国民心 <40 坐大（+3）否则渐衰（−3）。
    势到 0 散去；势满 100 则攻陷州县：剿抚费太仓 −2/旬，非 ABM 省每 3 旬税额 −1%、人口 −0.3%/旬。"""
    pv = next((n for n in w["prov"] if e["t"].startswith(n)), None)
    abm_pv = ab is not None and pv in ab["dmin"]
    if pv:
        if rank <= 2 and not (abm_pv and e.get("src") == "ABM"): eff(w, "min:" + pv, -1)
        grow = 5 if w["prov"][pv]["min"] < 40 else -5
    else:
        if rank <= 2: eff(w, "minxin", -1)
        grow = 3 if w["minxin"] < 40 else -3
    e["s"] = clamp(e["s"] + grow)
    if e["s"] <= 0:
        w["active"].remove(e); notes.append("%s %s 民心稍定，从乱者渐散" % (e["id"], e["t"])); return
    if e["s"] >= 100:
        e["ko"] = e.get("ko", 0) + 1
        if rank <= 2: eff(w, "tc", -2); w["acc"]["mil"] = r1(w["acc"]["mil"] + 2)
        if pv and not abm_pv:
            if e["ko"] % 3 == 1: eff(w, "tax:" + pv, -1)
            eff(w, "pop:" + pv, -r1(w["prov"][pv]["pop"] * 0.003))
        if e["ko"] % 3 == 1:
            notes.append("%s %s 势极，攻陷州县（剿抚费太仓−2/旬%s）" % (e["id"], e["t"], ("，%s税额、人口日减" % pv) if pv and not abm_pv else ""))


# ----
    amt = num(a.amount, "--amount")
    if amt > 0:
        paid, _ = pay(w, a.src, amt, notes); funded = paid >= 3
    elif w.get("bal"):  # P4：查案不再白查——无拨银也耗办案经费 2 万两
        pay(w, a.src, 2, notes); notes.append("办案经费 2 万两")
    if w.get("bal"): eff(w, "dang", 1)  # P4：每查一案，朝议纷纷

# ----
    elif code == "丰":
        add = r1(max(0, w["tc"]) * 0.05) if not w.get("bal") else r1(sum(p["tax"] for p in w["prov"].values()) / 18.0)  # P4：按两旬税额，不再按太仓 5% 复利
        eff(w, "tc", add); eff(w, "minxin", 3)
        w["acc"]["inc"] = r1(w["acc"]["inc"] + add)
        out["后果"] = "太仓+%.1f，民心+3" % add

# ----
def abm_writeback(w, ab, notes):
    """ABM 回写账本：三省人口按 ABM 增减，其中出三省者记入其余诸省；某省起事 → 已有「某省民变」则势+5，否则立案（k=rebel，出兵平叛照旧）。"""
    if ab.get("dtc"): eff(w, "tc", ab["dtc"]); w["acc"]["inc"] = r1(w["acc"]["inc"] + ab["dtc"])   # 开中：运司盐银少收
    for pv, d in ab.get("darmy", {}).items():  # 清勾：勾回逃军，补军额
        key = {"宣大": "xuanda", "北直隶": "jingying"}.get(pv)
        if key: eff(w, "army:" + key, d); notes.append("清勾%s逃军 %.2f 万丁归伍" % (pv, d))
    for pv, d in ab.get("dpop", {}).items(): eff(w, "pop:" + pv, d)   # 三省人口：生死与外流
    if ab.get("dout"): eff(w, "pop:其余诸省", ab["dout"])               # 只有出三省者记入其余诸省
    w["abm"]["lpop"] = [w["prov"][p]["pop"] for p in ab["dmin"]]       # 记下回写后的三省账本人口，下旬 ABM 吸收其间的账本人口冲击
    for pv in ab.get("calm", []):  # ABM 起事者已散尽：社会模拟立的那件民变随之了结
        e = find_ev(w, pv + "民变", ("rebel",))
        if e and e.get("src") == "ABM":
            w["active"].remove(e); notes.append("%s %s 从乱者散尽，民变平息" % (e["id"], e["t"]))
    for rb in ab.get("rebel", []):
        pv = rb["prov"]; old = find_ev(w, pv + "民变", ("rebel",))
        if old: old["s"] = clamp(old["s"] + 5); notes.append("%s民变蔓延 %s 势+5（社会模拟：约%.1f万口从乱）" % (pv, old["id"], rb["kou"]))
        else:
            e = new_ev(w, t=pv + "民变", who="兵部", k="rebel", s=clamp(20 + min(30, round(rb["kou"] * 10))), due=0, p=0, src="ABM")
            notes.append("%s饥民聚众起事 %s（社会模拟：约%.1f万口），势%d" % (pv, e["id"], rb["kou"], e["s"]))


```
