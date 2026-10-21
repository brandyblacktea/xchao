你是 numpy 代码审稿人。下面是一个代表户经济模拟里的两个函数 market 与 lending（及辅助函数），和它们用的参数表。
背景：S["h"] 户级列（同省 wt 相同；county 县号；status 0 在籍/1 逃户/2 流民/3 从乱）；S["c"] 县级列（price, mstock 商粮, msilver 商号银池, inbound 下旬到货）；单位是代表户（石/两），跨省换算乘 wt。
只找真实 bug（最多 6 条，每条 ≤3 行）：守恒破坏（粮/银凭空增减，注明哪些是故意的汇：城市外需进银、外地输入出银、客商资本补银池、损耗、日用开销、坏账核销、贱卖损失）、同一户多次转移、下标/掩码错位、除零/NaN、顺序错误。每条给代码片段位置和修法。没有把握的不报。没有 bug 就说没有。中文。

参数表：
```
    # ---- P2 ----（全部游戏假设）
    "price_step":   (0.20, 0.0, 0.5, "县粮价每旬最大变动比例", True),
    "price_revert": (0.15, 0.0, 0.5, "每旬向 price0 回归的指数", True),
    "price_band":   ((0.5, 3.0), 0.1, 10.0, "县粮价夹在 price0×(下,上)", True),
    "sell_keep":    (0.5, 0.2, 3.0, "农户自留几年口粮后才出售余粮", True),
    "sell_rate":    (0.3, 0.0, 1.0, "余粮每旬出售比例", True),
    "margin":       (0.05, 0.0, 0.5, "商人加价（买价=县价×(1+margin)）", True),
    "city_rate":    (0.05, 0.0, 0.2, "商粮每旬流向城市/外地比例", True),
    "ship_cost_in": (0.15, 0.0, 1.0, "省内县际运费/价", True),
    "ship_cost_bx": (0.35, 0.0, 1.0, "北直隶→宣大运费/价", True),
    "ship_cost_kz": (0.08, 0.0, 1.0, "开中时北直隶→宣大运费/价", True),
    "ship_cap":     (0.2, 0.0, 1.0, "每旬可外运商粮比例上限", True),
    "mstock0_xun":  (3.0, 0.0, 36.0, "开局县商粮=几旬县口粮", True),
    "debt_rate":    (0.007, 0.0, 0.05, "旬息（≈月息二分）", True),
    "debt_writeoff":(0.005, 0.0, 0.05, "旧债每旬坏账核销比例", True),
    "repay_rate":   (0.5, 0.0, 1.0, "闲银还债比例/旬", True),
    "loan_ltv":     (0.6, 0.0, 1.0, "田产抵借额度/田价", True),
    "credit_kou":   (0.5, 0.0, 5.0, "两/口 无田信用额度", True),
    "lend_share":   (0.5, 0.0, 1.0, "放贷户闲银可出借比例", True),
    "lend_keep":    ((20, 50, 100, 20), 0, 1000, "两 放贷户自留（地主/士绅/庄田主/商人）", True),
    "land_price_years": (2.0, 0.5, 10.0, "田价=几年毛产值", True),
    "sale_ratio":   (0.3, 0.05, 1.0, "债>田价×此比例即卖田", True),
    "p_guiji":      (0.0008, 0.0, 0.05, "诡寄每旬基准概率", True),
    "guiji_arrear_k": (4.0, 0.0, 20.0, "有欠户诡寄概率倍增", True),
    "guiji_frac":   (0.5, 0.0, 1.0, "每次诡寄挪走的黄册田比例", True),
    "guiji_fee":    (0.1, 0.0, 1.0, "付士绅=挪走年税额×此比例", True),
    "p_touxian":    (0.003, 0.0, 0.05, "投献每旬概率（满足条件者）", True),
    "touxian_anger":(75.0, 0.0, 100.0, "投献不满阈值", True),
    "flee_base":    (0.0001, 0.0, 0.01, "逃亡每旬基准概率", True),
    "flee_hung":    (0.05, 0.0, 0.5, "× max(0,hung−0.1)", True),
    "flee_anger":   (0.01, 0.0, 0.2, "× max(0,anger−70)/30", True),
    "flee_debt":    (0.005, 0.0, 0.1, "债超额度时加", True),
    "move_p":       (0.5, 0.0, 1.0, "流民每旬迁往本省低价县概率", True),
    "settle_hung":  (0.15, 0.0, 1.0, "县 hung 均值低于此才可落籍", True),
    "settle_p":     (0.05, 0.0, 0.5, "流民每旬落籍为佃户概率", True),
    "settle_till":  (5.0, 0.0, 30.0, "落籍佃种亩数", True),
    "leave_p":      (0.01, 0.0, 0.5, "流民每旬出三省概率", True),
    "rev_liu":      (0.05, 0.0, 1.0, "起事：县流民率阈值", True),
    "rev_anger":    (65.0, 0.0, 100.0, "起事：县平均不满阈值", True),
    "rev_p":        (0.2, 0.0, 1.0, "超阈值时每旬起事概率", True),
    "rev_join":     (85.0, 0.0, 100.0, "不满超过此值者从乱", True),
    "rev_calm":     (25.0, 0.0, 100.0, "平定后散为流民，不满降", True),
    "ext_import":   (0.08, 0.0, 1.0, "粮价超阈时每旬外地输入上限=正常库存×此比例", True),
    "ext_import_at":(1.5, 1.0, 3.0, "粮价/price0 超过此值才有外地粮输入", True),
    "silver_spend": (0.01, 0.0, 0.1, "每旬非粮开销=存银×此比例", True),
    "rev_min_kou":  (0.5, 0.0, 10.0, "一旬一省起事达此万口才在账本立案/加势", True),
    "rev_disperse": (0.04, 0.0, 0.5, "从乱者每旬逃散/受抚概率（账本未平定时）", True),
    "birth_p":      (0.0012, 0.0, 0.01, "饱食户每旬添一口概率（≈年增 0.8%）", True),
    "death_hung":   (0.01, 0.0, 0.1, "每旬减一口概率 = 此值 × 饥饿指数", True),
    "army_ration":  (6.0, 2.0, 12.0, "石/兵/年 宣大军需（含马料）", True),
```
代码：
```python
# ================= P2 · market（Pi deepseek-flash 编写，我审改）=================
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
    # 我改：农户留够 sell_keep 年口粮才卖（原「留到下次收获」致秋后粮被外运、春荒断粮）
    reserve = kou * float(par("food_need")) * float(par("sell_keep"))
    offer_raw = np.where(active, float(par("sell_rate")) * np.maximum(grain - reserve, 0.0), 0.0)
    price_hh = c["price"].astype(np.float64)[county]
    Offer = np.bincount(county, weights=offer_raw, minlength=nc)
    # 我加：客商资本——县商号银池不低于 2×正常库存值（外地客商带银来收粮；由外需售粮回收）
    R = np.bincount(county, weights=np.where(active, kou * float(par("food_need")) / XUN_PER_YEAR, 0.0), minlength=nc) * float(par("mstock0_xun"))
    floor = 2.0 * R * c["price"].astype(np.float64)
    ctx["capital_in"] = np.maximum(floor - msilver, 0.0); msilver = np.maximum(msilver, floor)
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
    # 我改：以「正常库存」R=mstock0_xun 旬县口粮为基准（原 k_turn×avail 写法使粮价长期贴底）
    denom = Dt + R + avail
    pressure = np.divide(Dt + R - avail, denom, out=np.zeros(nc, dtype=np.float64),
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
    # 我改：只有超出正常库存 R 的商粮才外流（价低外流更多，弹性 2）；价高时由外地输入（漕运/客商，晚一期到）
    out = np.maximum(mstock - R, 0.0) * float(par("city_rate")) * np.minimum(3.0, ratio * ratio)
    mstock -= out
    msilver += out * price_c
    pr = np.divide(price_c, price0, out=np.ones(nc, dtype=np.float64), where=price0 > 0)
    imp = R * float(par("ext_import")) * np.clip(pr - float(par("ext_import_at")), 0.0, 1.0)
    pay_imp = np.minimum(imp * price_c, msilver)              # 商号付银买进外地粮（银流出三省）
    imp = np.divide(pay_imp, price_c, out=np.zeros(nc, dtype=np.float64), where=price_c > 0)
    msilver -= pay_imp; inbound += imp
    ctx["ext_import"] = imp; ctx["city_out"] = out

    # ---- 7. 县际调运（晚一期到、有上限）----
    _market_ship(S, ctx, mstock, inbound, cwt)

    # ---- 8. 损耗 ----
    rot = 1.0 - float(par("grain_rot"))
    grain *= rot
    silver *= 1.0 - float(par("silver_spend"))                 # 我改：非粮日用开销（银的汇）
    mstock *= rot

    # ---- R1：商号银池超额部分作利润均分给本县在籍商人户 ----
    excess = np.maximum(0.0, msilver - 2.0 * (mstock + R) * price_c)   # 我改：留足按正常库存计的周转银（原按 mstock，缺粮时银池被分光、收不了粮）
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


# ================= P2 · lending（Pi deepseek-flash 编写，我审改）=================
# ---------------- P2 借贷与卖田（T2 + R3/R4/R5/R8） ----------------

def _lending_land_price(S):
    """每户所在县田价（两/亩）：land_price_years × 县亩产 × price0（R4，不随市价螺旋）。"""
    h = S["h"]; c = S["c"]
    county = h["county"]
    p0 = np.asarray(par("price0"), dtype=np.float64)[c["cprov"].astype(np.int64)]
    return (float(par("land_price_years"))
            * c["yield"].astype(np.float64)[county]
            * p0[county])


def credit_limit(S):
    """每户信用额度（两）：田产抵借 + 口数信用。供 T2 与 migrate 复用。"""
    h = S["h"]
    land_price = _lending_land_price(S)
    return (h["land_real"].astype(np.float64) * land_price * float(par("loan_ltv"))
            + h["kou"].astype(np.float64) * float(par("credit_kou")))


def _lending_lender_keep(kind):
    """放贷户按户类自留银（两）：地主/士绅/庄田主/商人。"""
    keep = np.asarray(par("lend_keep"), dtype=np.float64)
    table = np.zeros(len(KINDS), dtype=np.float64)
    table[DIZHU], table[SHEN], table[ZHUANG], table[SHANG] = keep
    return table[kind]


def lending(S, ctx):
    """T2：计息 → 还债 → 借银买粮 → 卖田抵债（兼并）。写 ctx["sold"]（3，卖田户数×wt）。"""
    h = S["h"]; c = S["c"]
    N = len(h["prov"])
    prov = h["prov"].astype(np.int64)
    county = h["county"].astype(np.int64)
    kind = h["kind"].astype(np.int64)
    wt = h["wt"].astype(np.float64)
    kou = h["kou"].astype(np.float64)
    price = c["price"].astype(np.float64)[county]
    nc = len(c["cprov"])

    silver = h["silver"].astype(np.float64)
    debt = h["debt"].astype(np.float64)
    creditor = h["creditor"].astype(np.int64)
    landlord = h["landlord"].astype(np.int64)
    act = h["status"] == ST_ZAI
    valid_cred = (creditor >= 0) & (creditor < N)

    # ---- 1. 计息 ----
    debt = np.where(debt > 0, debt * (1.0 + float(par("debt_rate")) - float(par("debt_writeoff"))), debt)  # 我加：赖账/坏账核销

    # ---- 2. 还债：留足到下次收获的口粮，闲银按 repay_rate 还；银付给债主 ----
    reserve = kou * float(par("food_need")) / 12.0 * months_to_harvest(ctx["month"])
    cash_need = price * np.maximum(reserve - h["grain"].astype(np.float64), 0.0)
    avail = np.maximum(silver - cash_need, 0.0)
    repay = np.minimum(debt, float(par("repay_rate")) * avail)
    repay = np.where(valid_cred, repay, 0.0)          # 无债主的欠款不凭空付银
    debt = np.maximum(debt - repay, 0.0)
    silver = silver - repay
    if valid_cred.any():
        sold_to = creditor[valid_cred]
        silver += np.bincount(sold_to, weights=repay[valid_cred], minlength=N)
    done = debt < 0.01
    debt[done] = 0.0
    creditor[done] = -1

    # ---- 3. 借银买粮：缺口自算（R8，税后口径），额度受信用与旧债约束 ----
    borrower_kind = (kind == ZG) | (kind == DIAN) | (kind == JUN) | (kind == LI) | (kind == SHANG)
    lender_kind = (kind == DIZHU) | (kind == SHEN) | (kind == ZHUANG) | (kind == SHANG)
    deficit = np.maximum(0.0, kou * float(par("food_need")) / XUN_PER_YEAR
                         - h["grain"].astype(np.float64))
    want = np.maximum(0.0, deficit * price * (1.0 + float(par("margin"))) - silver)
    if tax_share(ctx["month"]) > 0.0:                 # 征期：旧欠也催生借款需求
        want = want + h["arrear"].astype(np.float64) * 0.5
    credit = credit_limit(S)
    room = np.maximum(0.0, credit - debt)
    want = np.where(act & borrower_kind, np.minimum(want, room), 0.0)

    lendable = np.where(
        act & lender_kind,
        float(par("lend_share")) * np.maximum(
            silver - _lending_lender_keep(kind), 0.0),
        0.0)

    D = np.bincount(county, weights=want, minlength=nc)
    Lc = np.bincount(county, weights=lendable, minlength=nc)
    fill = np.divide(np.minimum(D, Lc), D, out=np.zeros_like(D), where=D > 0.0)  # R3：D=0 不借
    borrow = want * fill[county]
    lfrac = np.divide(np.minimum(D, Lc), Lc, out=np.zeros_like(Lc), where=Lc > 0.0)  # 我改：贷方按所借总额/可贷总额出银（原写法 L>D 时多扣银）
    lend_out = lendable * lfrac[county]

    # 无债主的借方：在本县贷方中按 lendable 加权随机定债主
    need_cred = (borrow > 0.0) & (creditor < 0)
    if need_cred.any():
        rng = ctx["rng"]
        for ci in np.flatnonzero(np.bincount(county[need_cred], minlength=nc) > 0):
            idx = np.flatnonzero(need_cred & (county == ci))
            li = np.flatnonzero((county == ci) & (lendable > 0.0))
            if idx.size == 0 or li.size == 0:
                continue
            w = lendable[li]
            cred = rng.choice(li, size=idx.size, p=w / w.sum())
            creditor[idx] = cred

    silver = silver + borrow
    silver = silver - lend_out
    debt = debt + borrow

    # ---- 4. 卖田抵债（R5）：全卖；田价先抵债，余额由债主付，付不出算贱卖损失 ----
    land_price = _lending_land_price(S)
    land_real = h["land_real"].astype(np.float64)
    land_reg = h["land_reg"].astype(np.float64)
    land_value = land_real * land_price
    cred_ok = np.zeros(N, dtype=bool)
    if valid_cred.any():
        cred_ok[valid_cred] = act[creditor[valid_cred]]   # 债主须在籍
    seller = (act & (kind == ZG) & (land_real > 0.0) & (land_value > 0.0)
              & (debt > float(par("sale_ratio")) * land_value)
              & valid_cred & cred_ok)

    if seller.any():
        sl = np.flatnonzero(seller)
        val = land_value[sl]
        d0 = debt[sl]
        cred = creditor[sl]
        debt_after = np.maximum(0.0, d0 - val)
        surplus = np.maximum(0.0, val - d0)
        pay = np.minimum(silver[cred], surplus)           # creditor 实际付给卖方的余额
        silver -= np.bincount(cred, weights=pay, minlength=N)
        silver[sl] += pay                                 # 付不出的部分即贱卖损失，不造银

        debt[sl] = debt_after
        creditor[sl] = np.where(debt_after > 0.0, cred, -1)

        # 田产（实田 + 黄册）全部过给债主；卖方转佃户，till 不动
        add_real = np.bincount(cred, weights=land_real[sl], minlength=N)
        add_reg = np.bincount(cred, weights=land_reg[sl], minlength=N)
        land_real += add_real
        land_reg += add_reg
        land_real[sl] = 0.0
        land_reg[sl] = 0.0
        kind[sl] = DIAN
        landlord[sl] = cred

        ctx["sold"] = np.bincount(prov[sl], weights=wt[sl], minlength=3).astype(np.float64)
    else:
        ctx["sold"] = np.zeros(3, dtype=np.float64)

    # ---- 写回（保持 H_COLS 的 dtype） ----
    h["silver"] = silver.astype(H_COLS["silver"])
    h["debt"] = debt.astype(H_COLS["debt"])
    h["creditor"] = creditor.astype(H_COLS["creditor"])
    h["land_real"] = land_real.astype(H_COLS["land_real"])
    h["land_reg"] = land_reg.astype(H_COLS["land_reg"])
    h["kind"] = kind.astype(H_COLS["kind"])
    h["landlord"] = landlord.astype(H_COLS["landlord"])


```
