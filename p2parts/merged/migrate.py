from socsim import *


def _migrate_credit(h, c, prov, county):
    """T2/R4 口径的信用额度（两/户）。"""
    yld = c["yield"].astype(np.float64)[county]
    p0 = np.asarray(par("price0"), dtype=np.float64)[prov]
    land = h["land_real"].astype(np.float64) * yld * p0
    return (land * float(par("land_price_years")) * float(par("loan_ltv"))
            + h["kou"].astype(np.float64) * float(par("credit_kou")))


def _migrate_flee_transfer(h, fled):
    """逃户的 arrear / land_reg 按同里其余在籍户 (land_reg+0.1) 摊入；无人则核销。"""
    n = len(fled)
    arrear = h["arrear"].astype(np.float64)
    land_reg = h["land_reg"].astype(np.float64)
    if not fled.any():
        return arrear.astype(H_COLS["arrear"]), land_reg.astype(H_COLS["land_reg"])

    uli, inv = np.unique(h["li"].astype(np.int64), return_inverse=True)
    # 每个里的逃户总量
    tot_ar = np.bincount(inv, weights=arrear * fled, minlength=len(uli))
    tot_reg = np.bincount(inv, weights=land_reg * fled, minlength=len(uli))
    # 同里其余在籍户的承接权重
    recv = (~fled) & (h["status"] == ST_ZAI)
    basis = np.where(recv, land_reg + 0.1, 0.0)
    bas_sum = np.bincount(inv, weights=basis, minlength=len(uli))
    share = np.divide(basis, bas_sum[inv], out=np.zeros(n, dtype=np.float64),
                      where=bas_sum[inv] > 0)
    add_ar = tot_ar[inv] * share
    add_reg = tot_reg[inv] * share

    # 逃户清零（无户可摊时即 R7 核销）；承接户旧值 + 摊入值
    arrear = np.where(fled, 0.0, arrear + add_ar)
    land_reg = np.where(fled, 0.0, land_reg + add_reg)
    return arrear.astype(H_COLS["arrear"]), land_reg.astype(H_COLS["land_reg"])


def _migrate_free_land(h, status):
    """R2：出租户可租余量 = land_real - 自种 till - 其佃户 till 之和。"""
    n = len(h["prov"])
    till = h["till"].astype(np.float64)
    landlord = h["landlord"]
    ten = landlord >= 0
    ten_till = np.bincount(landlord[ten], weights=till[ten], minlength=n)
    rental = ((h["kind"] == DIZHU) | (h["kind"] == SHEN) | (h["kind"] == ZHUANG))
    cand = rental & (status == ST_ZAI)
    free = h["land_real"].astype(np.float64) - till - ten_till
    cand &= free >= 1.0
    return free, cand


def _migrate_settle(S, ctx, n, county):
    """T4 落籍 + R2：不造田，按 free 加权选本县出租户，till 不超 free。"""
    h = S["h"]; c = S["c"]
    rng = ctx["rng"]
    nc = len(c["cprov"])
    wt = h["wt"].astype(np.float64)
    status = h["status"].astype(np.int8)
    st2 = status == ST_LIU
    if not st2.any():
        return status

    # 县 hung 均值（按户 wt 加权）
    wsum = np.bincount(county, weights=wt, minlength=nc)
    havg = np.divide(np.bincount(county, weights=h["hung"].astype(np.float64) * wt, minlength=nc),
                     wsum, out=np.ones(nc, dtype=np.float64), where=wsum > 0)
    ok_county = havg < float(par("settle_hung"))

    free, cand = _migrate_free_land(h, status)
    settle = st2 & ok_county[county] & (rng.random(n) < float(par("settle_p")))
    if not settle.any():
        return status

    # 逐县抽样（县数 ≤38）；每次抽中的地主可能承接多户，最后按 free 缩放防超租。
    for ci in np.unique(county[settle]):
        idx = np.flatnonzero(settle & (county == ci))
        cidx = np.flatnonzero(cand & (county == ci))
        if idx.size == 0:
            continue
        if cidx.size == 0:
            settle[idx] = False
            continue
        fw = free[cidx]
        if fw.sum() <= 0:
            settle[idx] = False
            continue
        pick = rng.choice(cidx, size=idx.size, replace=True, p=fw / fw.sum()).astype(np.int64)
        till_new = np.minimum(float(par("settle_till")), free[pick])
        # 同一地主本旬新落籍佃种总量不得超过其 free
        used = np.bincount(pick, weights=till_new, minlength=len(h["prov"]))
        scale = np.divide(free, used, out=np.ones_like(free), where=used > 0)
        scale = np.minimum(scale, 1.0)
        h["till"][idx] = (till_new * scale[pick]).astype(H_COLS["till"])
        h["landlord"][idx] = pick.astype(H_COLS["landlord"])
        h["li"][idx] = h["li"][pick].astype(H_COLS["li"])
        h["jia"][idx] = rng.integers(0, 10, size=idx.size).astype(H_COLS["jia"])
        h["kind"][idx] = DIAN
        h["anger"][idx] = np.maximum(h["anger"][idx].astype(np.float64) - 10.0, 0.0).astype(H_COLS["anger"])
        h["status"][idx] = ST_ZAI
        status[idx] = ST_ZAI
    return status


def migrate(S, ctx):
    """T4 迁移：逃亡/代赔 → 流民迁县 → 流民落籍 → 出省。"""
    h = S["h"]; c = S["c"]; rng = ctx["rng"]
    n = len(h["prov"])
    prov = h["prov"].astype(np.int64)
    county = h["county"].astype(np.int64)
    kind = h["kind"]
    status = h["status"].astype(np.int8)
    wt = h["wt"].astype(np.float64)
    kou = h["kou"].astype(np.float64)

    # ---- 逃亡 ----
    eligible = ((status == ST_ZAI)
                & ((kind == ZG) | (kind == DIAN) | (kind == JUN)))
    credit = _migrate_credit(h, c, prov, county)
    p = (float(par("flee_base"))
         + float(par("flee_hung")) * np.maximum(h["hung"].astype(np.float64) - 0.1, 0.0)
         + float(par("flee_anger")) * np.maximum(h["anger"].astype(np.float64) - 70.0, 0.0) / 30.0
         + np.where(h["debt"].astype(np.float64) > credit, float(par("flee_debt")), 0.0))
    p = np.clip(p, 0.0, 1.0)
    fled = eligible & (rng.random(n) < p)
    ctx["fled"] = np.bincount(prov, weights=fled.astype(np.float64) * wt, minlength=3)

    if fled.any():
        h["arrear"], h["land_reg"] = _migrate_flee_transfer(h, fled)
        h["land_real"] = np.where(fled, 0.0, h["land_real"].astype(np.float64)).astype(H_COLS["land_real"])
        h["till"] = np.where(fled, 0.0, h["till"].astype(np.float64)).astype(H_COLS["till"])
        h["landlord"] = np.where(fled, -1, h["landlord"]).astype(H_COLS["landlord"])
        h["status"] = np.where(fled, ST_LIU, status).astype(H_COLS["status"])
        status = h["status"].astype(np.int8)
        county = h["county"].astype(np.int64)

    # ---- 流民迁往本省最低价县（home 不动）----
    st2 = status == ST_LIU
    if st2.any():
        lowest = np.empty(3, dtype=np.int64)
        for i in range(3):
            m = c["cprov"] == i
            idx = np.flatnonzero(m)
            lowest[i] = idx[int(np.argmin(c["price"][m]))]
        move = st2 & (rng.random(n) < float(par("move_p")))
        h["county"] = np.where(move, lowest[prov], county).astype(H_COLS["county"])
        county = h["county"].astype(np.int64)

    # ---- 落籍（R2）----
    status = _migrate_settle(S, ctx, n, county)
    county = h["county"].astype(np.int64)

    # ---- 出省 ----
    st2 = status == ST_LIU
    leave = st2 & (rng.random(n) < float(par("leave_p")))
    h["status"] = np.where(leave, ST_TAO, status).astype(H_COLS["status"])
    ctx["out_pop"] = np.bincount(prov, weights=kou * wt * leave, minlength=3) / 1e4   # 我改：只计本旬出省者（原为累计）
