from socsim import *


def _qinggou_owner_capacity_ok(owner, amount, cap):
    """按给定顺序判断每户全额划田是否仍在该田主剩余 land_real 内（户主分组、组内保序）。"""
    m = owner.size
    if m == 0:
        return np.zeros(0, dtype=bool)
    # 按田主分组（stable → 组内保留随机顺序），算同组此前已请求的田亩数
    order = np.argsort(owner, kind="stable")
    own_s = owner[order]
    amt_s = amount[order]
    cap_s = cap[order]
    before_s = np.cumsum(amt_s) - amt_s
    start = np.r_[True, own_s[1:] != own_s[:-1]]
    start_pos = np.maximum.accumulate(np.where(start, np.arange(m), 0))
    group_before = before_s - before_s[start_pos]
    ok_s = (group_before + amt_s) <= cap_s + 1e-9
    ok = np.empty(m, dtype=bool)
    ok[order] = ok_s
    return ok


def qinggou(S, ctx):
    """T-b 清勾：流民军户按省概率勾回原籍县在籍、给屯田亩数；记 ctx["darmy"]（万丁）。"""
    h = S["h"]
    n = len(h["prov"])
    prov = h["prov"].astype(np.int64)
    status = h["status"]
    kind = h["kind"]
    wt = h["wt"].astype(np.float64)
    ding = h["ding"].astype(np.float64)

    qg = np.asarray(ctx.get("qinggou", np.zeros(3)), dtype=np.float64).reshape(-1)
    if qg.size < 3:
        qg = np.pad(qg, (0, 3 - qg.size))
    qg = np.clip(qg[:3], 0.0, 1.0)

    cand = (status == ST_LIU) & (kind == JUN) & (qg[prov] > 0.0)
    sel = cand & (ctx["rng"].random(n) < qg[prov])
    darmy = np.zeros(3, dtype=np.float64)
    if sel.any():
        idx = np.flatnonzero(sel)
        darmy = np.bincount(prov[idx], weights=ding[idx] * wt[idx], minlength=3) / 1e4

        # 勾回前记下原里，供同里在籍户连坐加怨
        sel_li = np.unique(h["li"][idx])

        h["status"][idx] = ST_ZAI
        h["county"][idx] = h["home"][idx]
        h["till"][idx] = float(par("settle_till"))
        h["landlord"][idx] = -1

        anger = h["anger"].astype(np.float64)
        anger[idx] = np.clip(anger[idx] + float(par("qg_anger")), 0.0, 100.0)
        same_li = ((h["status"] == ST_ZAI) & (~sel)
                   & np.isin(h["li"], sel_li))
        anger[same_li] = np.clip(anger[same_li] + float(par("qg_anger_li")), 0.0, 100.0)
        h["anger"] = anger.astype(H_COLS["anger"])

        h["status"] = h["status"].astype(H_COLS["status"])
        h["county"] = h["county"].astype(H_COLS["county"])
        h["till"] = h["till"].astype(H_COLS["till"])
        h["landlord"] = h["landlord"].astype(H_COLS["landlord"])

    ctx["darmy"] = darmy


def e02_return(S, w, ctx):
    """T-b 查案 E02：北直隶庄田按比例退佃，佃户升自耕农；删 abm.e02，记 ctx["e02_n"]。"""
    h = S["h"]
    n = len(h["prov"])
    ctx["e02_n"] = 0.0
    abm = w.get("abm") or {}
    if not abm.get("e02"):
        return

    prov = h["prov"]
    kind = h["kind"]
    status = h["status"]
    landlord = h["landlord"].astype(np.int64)
    till = h["till"].astype(np.float64)
    land_real = h["land_real"].astype(np.float64)
    land_reg = h["land_reg"].astype(np.float64)

    zhuang = np.flatnonzero((prov == 0) & (kind == ZHUANG))
    budget = float(land_real[zhuang].sum() * float(par("e02_frac"))) if zhuang.size else 0.0
    if budget > 0.0:
        owner_is_zhuang = np.zeros(n, dtype=bool)
        owner_is_zhuang[zhuang] = True
        valid_owner = (landlord >= 0) & (landlord < n)
        safe_owner = np.where(valid_owner, landlord, 0)
        cand = np.flatnonzero((status == ST_ZAI) & valid_owner
                              & owner_is_zhuang[safe_owner] & (till > 0.0))
        if cand.size:
            order = cand[ctx["rng"].permutation(cand.size)]
            own = landlord[order]
            amount = till[order]
            cap = land_real[own]
            fits_owner = _qinggou_owner_capacity_ok(own, amount, cap)

            # 随机序上按预算取整户；遇到田主容量不足的户跳过，预算不足则后面不再取
            asked = np.where(fits_owner, amount, 0.0)
            within_budget = np.cumsum(asked) <= budget + 1e-9
            take = fits_owner & within_budget
            chosen = order[take]

            if chosen.size:
                sel_amount = till[chosen]
                reduce = np.bincount(landlord[chosen], weights=sel_amount, minlength=n)
                land_real = np.maximum(land_real - reduce, 0.0)
                land_real[chosen] = sel_amount
                land_reg[chosen] = sel_amount

                h["kind"][chosen] = ZG
                h["landlord"][chosen] = -1
                h["land_real"] = land_real.astype(H_COLS["land_real"])
                h["land_reg"] = land_reg.astype(H_COLS["land_reg"])
                h["exempt"][chosen] = 0.0
                anger = h["anger"].astype(np.float64)
                anger[chosen] = np.clip(anger[chosen] - 15.0, 0.0, 100.0)
                h["anger"] = anger.astype(H_COLS["anger"])
                h["kind"] = h["kind"].astype(H_COLS["kind"])
                h["landlord"] = h["landlord"].astype(H_COLS["landlord"])
                h["exempt"] = h["exempt"].astype(H_COLS["exempt"])

                ctx["e02_n"] = float(h["wt"][chosen].astype(np.float64).sum())

    del w["abm"]["e02"]
