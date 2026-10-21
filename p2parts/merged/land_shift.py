from socsim import *


def _land_shift_targets(rng, sources, candidates_by_unit, units_of_sources):
    """通用随机目标：对每个 source 在其所属 unit 的候选数组中随机取一个。
    candidates_by_unit 为 dict[unit] -> 候选下标数组；无候选的 source 记为 -1。
    units_of_sources 与 sources 等长。"""
    target = np.full(sources.size, -1, dtype=np.int64)
    units = units_of_sources
    for unit in np.unique(units):
        pos = np.flatnonzero(units == unit)
        cand = candidates_by_unit.get(int(unit))
        if cand is None or cand.size == 0:
            continue
        pick = rng.integers(0, cand.size, size=pos.size)
        target[pos] = cand[pick]
    return target


def land_shift(S, ctx):
    """T3：诡寄（黄册田挂到士绅）与投献（实田投给庄田主，本户变佃户）。
    写 ctx["guiji"] / ctx["touxian"]：每省发生户数×wt（长度 3）。田价按 R4 用 price0。"""
    h = S["h"]; c = S["c"]; g = S["g"]
    N = len(h["prov"])
    prov = h["prov"]
    county = h["county"]
    nc = len(c["cprov"])
    rng = ctx["rng"]
    wt = h["wt"].astype(np.float64)
    st = h["status"]
    kind = h["kind"].astype(np.int8, copy=True)
    land_reg = h["land_reg"].astype(np.float64)
    land_real = h["land_real"].astype(np.float64)
    silver = h["silver"].astype(np.float64)
    debt = h["debt"].astype(np.float64)
    arrear = h["arrear"].astype(np.float64)
    anger = h["anger"].astype(np.float64)
    landlord = h["landlord"].astype(np.int32, copy=True)
    exempt = h["exempt"].astype(np.float64)
    guiji = np.zeros(3, dtype=np.float64)
    touxian = np.zeros(3, dtype=np.float64)

    # ================= 诡寄 =================
    active = st == ST_ZAI
    shen = active & (kind == SHEN)
    shen_idx = np.flatnonzero(shen)
    shen_by_county = {int(ci): shen_idx[county[shen_idx] == ci]
                      for ci in np.unique(county[shen_idx])}
    elig_g = active & ((kind == ZG) | (kind == DIZHU)) & (land_reg > 0.0)
    prob_g = float(par("p_guiji")) * (
        1.0 + float(par("guiji_arrear_k")) * (arrear > 0.0))
    prob_g = np.clip(prob_g, 0.0, 1.0)
    movers_g = elig_g & (rng.random(N) < prob_g)
    # 本县无士绅则不发生
    has_shen = np.zeros(nc, dtype=bool)
    has_shen[np.unique(county[shen_idx])] = True
    movers_g &= has_shen[county]
    src_g = np.flatnonzero(movers_g)
    if src_g.size:
        target_g = _land_shift_targets(rng, src_g, shen_by_county, county[src_g])
        ok = target_g >= 0
        src_g = src_g[ok]
        target_g = target_g[ok]
        if src_g.size:
            moved = land_reg[src_g] * float(par("guiji_frac"))
            fee = (moved * g["tax_rate"].astype(np.float64)[prov[src_g]]
                   * float(par("guiji_fee")))
            pay = np.minimum(silver[src_g], fee)
            land_reg[src_g] -= moved
            silver[src_g] -= pay
            # 多户可寄到同一士绅：bincount 汇总
            land_reg += np.bincount(target_g, weights=moved, minlength=N)
            silver += np.bincount(target_g, weights=pay, minlength=N)
            guiji = np.bincount(prov[src_g], weights=wt[src_g], minlength=3)

    # ================= 投献 =================
    # R4：田价=land_price_years×yield×price0（两/亩），不随市价
    price0 = np.asarray(par("price0"), dtype=np.float64)[c["cprov"]]
    land_price = (float(par("land_price_years"))
                  * c["yield"].astype(np.float64) * price0)          # 县级
    land_value = land_real * land_price[county]
    cond = (debt > 0.2 * land_value) | (anger > float(par("touxian_anger")))
    elig_t = active & (kind == ZG) & (land_real > 0.0) & cond
    movers_t = elig_t & (rng.random(N) < float(par("p_touxian")))
    src_t = np.flatnonzero(movers_t)

    zhuang = active & (kind == ZHUANG)
    z_idx = np.flatnonzero(zhuang)
    z_by_county = {int(ci): z_idx[county[z_idx] == ci]
                   for ci in np.unique(county[z_idx])}
    z_by_prov = {int(pi): z_idx[prov[z_idx] == pi]
                 for pi in np.unique(prov[z_idx])}
    if src_t.size:
        # 编码：县内优先用 county（0..nc-1），县内无庄田主退回本省（nc..nc+2）
        has_local = np.zeros(nc, dtype=bool)
        has_local[np.unique(county[z_idx])] = True
        t_unit = np.where(has_local[county[src_t]],
                          county[src_t].astype(np.int64),
                          nc + prov[src_t].astype(np.int64))
        t_pool = dict(z_by_county)
        t_pool.update({nc + pi: cand for pi, cand in z_by_prov.items()})
        target_t = _land_shift_targets(rng, src_t, t_pool, t_unit)
        ok = target_t >= 0
        src_t = src_t[ok]
        target_t = target_t[ok]
        if src_t.size:
            moved_real = land_real[src_t]
            add_real = np.bincount(target_t, weights=moved_real, minlength=N)
            land_real[src_t] = 0.0
            land_real += add_real
            land_reg[src_t] = 0.0                         # 入另册（黄册税基消失）
            kind[src_t] = DIAN
            landlord[src_t] = target_t.astype(np.int32)
            exempt[src_t] = 1.0                           # 庄户免役
            anger[src_t] = np.maximum(anger[src_t] - 10.0, 0.0)
            touxian = np.bincount(prov[src_t], weights=wt[src_t], minlength=3)

    # ================= 写回（保持 H_COLS dtype） =================
    h["land_reg"] = land_reg.astype(H_COLS["land_reg"])
    h["land_real"] = land_real.astype(H_COLS["land_real"])
    h["silver"] = silver.astype(H_COLS["silver"])
    h["kind"] = kind.astype(H_COLS["kind"])
    h["landlord"] = landlord.astype(H_COLS["landlord"])
    h["exempt"] = exempt.astype(H_COLS["exempt"])
    h["anger"] = np.clip(anger, 0.0, 100.0).astype(H_COLS["anger"])

    ctx["guiji"] = guiji
    ctx["touxian"] = touxian
