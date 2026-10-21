from socsim import *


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
    debt = np.where(debt > 0, debt * (1.0 + float(par("debt_rate"))), debt)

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
