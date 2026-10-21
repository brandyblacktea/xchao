from socsim import *


# ---------------- P2 粮市（T1 + R1/R3/R4/R6） ----------------

def _market_county_wt(S):
    """每县代表户的 wt（同省内相同；空县回落到本省 wt，仍无则 1）。"""
    h = S["h"]; c = S["c"]
    nc = len(c["cprov"])
    cnt = np.bincount(h["county"].astype(np.int64), minlength=nc).astype(np.float64)
    sw = np.bincount(h["county"].astype(np.int64),
                     weights=h["wt"].astype(np.float64), minlength=nc)
    cwt = np.divide(sw, cnt, out=np.ones(nc, dtype=np.float64), where=cnt > 0)
    cprov = c["cprov"].astype(np.int64)
    for p in range(3):
        m = cprov == p
        if not m.any():
            continue
        hp = h["prov"].astype(np.int64) == p
        fill = float(h["wt"][hp][0]) if hp.any() else 1.0
        cwt[m & (cnt <= 0)] = fill
    return cwt


def _market_ship(S, ctx, mstock, inbound, cwt):
    """T1⑤：县际调运（晚一期到货）。只在有正价差时发运；县际不动银。"""
    c = S["c"]
    nc = len(c["cprov"])
    cprov = c["cprov"].astype(np.int64)
    price = c["price"].astype(np.float64)
    cost_in = float(par("ship_cost_in"))
    cost_bx = float(par("ship_cost_bx"))
    cost_kz = float(par("ship_cost_kz"))
    ship_cap = float(par("ship_cap"))
    kz = bool(ctx.get("kaizhong", False))
    XD = 2

    for i in range(nc):
        pi = price[i]
        if pi <= 0.0 or mstock[i] <= 0.0:
            continue
        best_j = -1
        best_gap = 0.0
        best_cap = ship_cap

        # 本省最高价县（排除本县）
        same = np.flatnonzero((cprov == cprov[i]) & (np.arange(nc) != i))
        if same.size:
            j = int(same[int(np.argmax(price[same]))])
            gap = price[j] - pi * (1.0 + cost_in)
            if gap > best_gap:
                best_j, best_gap, best_cap = j, gap, ship_cap
        # 北直隶各县另可选宣大最高价县；开中时运费低、上限翻倍
        if cprov[i] == 0:
            xd = np.flatnonzero(cprov == XD)
            if xd.size:
                j = int(xd[int(np.argmax(price[xd]))])
                cost = cost_kz if kz else cost_bx
                gap = price[j] - pi * (1.0 + cost)
                if gap > best_gap:
                    best_j, best_gap = j, gap
                    best_cap = ship_cap * (2.0 if kz else 1.0)

        if best_j < 0:
            continue
        q = best_cap * mstock[i] * min(1.0, best_gap / pi)
        q = min(q, mstock[i])
        if q <= 0.0:
            continue
        mstock[i] -= q
        conv = cwt[i] / cwt[best_j] if cwt[best_j] > 0 else 1.0
        inbound[best_j] += q * conv


def market(S, ctx):
    """T1：到货 → 自食 → 余粮出售 → 缺粮/军需购买 → 调价 → 城市外需
    → 县际调运 → 损耗 → 饥饿更新。写 ctx["army_short"]/["army_short_real"]，留 h["_unmet"]。"""
    h = S["h"]; c = S["c"]
    n = len(h["prov"])
    nc = len(c["cprov"])
    county = h["county"].astype(np.int64)
    kind = h["kind"].astype(np.int64)
    status = h["status"].astype(np.int64)
    kou = h["kou"].astype(np.float64)

    price0 = np.asarray(par("price0"), dtype=np.float64)[c["cprov"].astype(np.int64)]
    grain = h["grain"].astype(np.float64)
    silver = h["silver"].astype(np.float64)
    mstock = c["mstock"].astype(np.float64).copy()
    msilver = c["msilver"].astype(np.float64).copy()
    inbound = c["inbound"].astype(np.float64).copy()
    cwt = _market_county_wt(S)

    # 市场参与者：在籍与流民；逃户退出一切计算，从乱户不吃市场粮
    active = (status == ST_ZAI) | (status == ST_LIU)

    # ---- 1. 到货 ----
    mstock += inbound
    inbound[:] = 0.0

    # ---- 2. 先吃自家粮 ----
    need = np.where(active, kou * float(par("food_need")) / XUN_PER_YEAR, 0.0)
    eat = np.minimum(grain, need)
    grain -= eat
    deficit = need - eat

    # ---- 3. 余粮出售：由县商号银池付银，出售量受 msilver/price 限制 ----
    reserve = kou * float(par("food_need")) / 12.0 * months_to_harvest(ctx["month"])
    offer_raw = np.where(active, float(par("sell_rate")) * np.maximum(grain - reserve, 0.0), 0.0)
    price_hh = c["price"].astype(np.float64)[county]
    Offer = np.bincount(county, weights=offer_raw, minlength=nc)
    cash_cap = np.divide(msilver, c["price"].astype(np.float64),
                         out=np.zeros(nc, dtype=np.float64),
                         where=c["price"].astype(np.float64) > 0)
    sale = np.minimum(Offer, cash_cap)
    sfrac = np.divide(sale, Offer, out=np.zeros(nc, dtype=np.float64), where=Offer > 0)
    offer = offer_raw * sfrac[county]
    grain -= offer
    silver += offer * price_hh
    msilver -= np.bincount(county, weights=offer * price_hh, minlength=nc)
    mstock += np.bincount(county, weights=offer, minlength=nc)

    # ---- 4. 缺粮户买 + 军买：按县同比例配给 ----
    buy_price = price_hh * (1.0 + float(par("margin")))
    dem = np.minimum(deficit, np.divide(silver, buy_price,
                                       out=np.zeros(n, dtype=np.float64), where=buy_price > 0))
    army_dem = ctx.get("army_dem", 0.0)
    army = np.asarray(army_dem, dtype=np.float64)
    if army.ndim == 0:
        army = np.full(nc, float(army), dtype=np.float64)
    else:
        army = army.reshape(-1).copy()
        if army.size < nc:
            army = np.pad(army, (0, nc - army.size))
        elif army.size > nc:
            army = army[:nc]

    avail = mstock.copy()                       # 第 4 步前的商粮
    Dlocal = np.bincount(county, weights=dem, minlength=nc)
    Dt = Dlocal + army
    fill = np.minimum(1.0, np.divide(mstock, Dt, out=np.ones(nc, dtype=np.float64),
                                     where=Dt > 0))          # R3：Dt=0 → fill=1
    buy = dem * fill[county]
    pay = buy * buy_price
    silver -= pay
    msilver += np.bincount(county, weights=pay, minlength=nc)

    army_buy = army * fill
    # 军买同样按 R1「买方付银」进商号银池；军费在账本已扣，此处视为外部划入
    msilver += army_buy * c["price"].astype(np.float64) * (1.0 + float(par("margin")))
    mstock -= np.bincount(county, weights=buy, minlength=nc) + army_buy

    army_short = float(np.sum(army * (1.0 - fill)))          # 代表户石
    xd = h["prov"].astype(np.int64) == 2
    xd_wt = float(h["wt"][xd][0]) if xd.any() else 1.0
    ctx["army_short"] = army_short
    ctx["army_short_real"] = army_short * xd_wt

    # ---- 5. 调价（R4：step 0.20，revert 0.15，band 0.5–3.0）----
    turnover = float(par("k_turn")) * avail
    denom = Dt + turnover
    pressure = np.divide(Dt - turnover, denom, out=np.zeros(nc, dtype=np.float64),
                         where=denom > 0)
    pressure = np.clip(pressure, -1.0, 1.0)
    p1 = c["price"].astype(np.float64) * (1.0 + float(par("price_step")) * pressure)
    p2 = p1 * np.power(np.divide(price0, p1, out=np.ones(nc, dtype=np.float64),
                                 where=p1 > 0), float(par("price_revert")))
    lo, hi = np.asarray(par("price_band"), dtype=np.float64)
    c["price"] = np.clip(p2, lo * price0, hi * price0).astype(C_COLS["price"])
    price_c = c["price"].astype(np.float64)

    # ---- 6. 城市/外地需求：外需银进商号银池（契约明说的外部流入）----
    ratio = np.divide(price0, price_c, out=np.ones(nc, dtype=np.float64), where=price_c > 0)
    out = mstock * float(par("city_rate")) * np.minimum(2.0, ratio)
    mstock -= out
    msilver += out * price_c

    # ---- 7. 县际调运（晚一期到、有上限）----
    _market_ship(S, ctx, mstock, inbound, cwt)

    # ---- 8. 损耗 ----
    rot = 1.0 - float(par("grain_rot"))
    grain *= rot
    mstock *= rot

    # ---- R1：商号银池超额部分作利润均分给本县在籍商人户 ----
    excess = np.maximum(0.0, msilver - 2.0 * mstock * price_c)
    merch = (status == ST_ZAI) & (kind == SHANG)
    mcnt = np.bincount(county[merch], minlength=nc).astype(np.float64)
    per = np.divide(excess, mcnt, out=np.zeros(nc, dtype=np.float64), where=mcnt > 0)
    if merch.any():
        silver += np.where(merch, per[county], 0.0)
        msilver -= np.bincount(county[merch], weights=per[county[merch]], minlength=nc)

    # ---- 9. 未满足比例与饥饿指数（同 P1 consume）----
    unmet = np.clip(np.divide(deficit - buy, need, out=np.zeros(n, dtype=np.float64),
                              where=need > 0), 0.0, 1.0)
    alpha = float(par("hung_alpha"))
    hung = (1.0 - alpha) * h["hung"].astype(np.float64) + alpha * unmet

    # ---- 写回；保持列 dtype，清理浮点毛刺 ----
    grain = np.maximum(grain, 0.0)
    silver = np.maximum(silver, 0.0)
    mstock = np.maximum(mstock, 0.0)
    msilver = np.maximum(msilver, 0.0)
    h["_unmet"] = unmet
    h["grain"] = grain.astype(H_COLS["grain"])
    h["silver"] = silver.astype(H_COLS["silver"])
    h["hung"] = hung.astype(H_COLS["hung"])
    c["mstock"] = mstock.astype(C_COLS["mstock"])
    c["msilver"] = msilver.astype(C_COLS["msilver"])
    c["inbound"] = inbound.astype(C_COLS["inbound"])
