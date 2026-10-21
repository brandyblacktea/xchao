from socsim import *


def revolt(S, ctx):
    """T5 县级起事：流民率与按口平均不满双超阈值时，status∈{0,2} 且 anger>rev_join 的户从乱。
    写 ctx["revolt"] = [(省号, 县号, 新增从乱万口)]（逐县列出，不合并）。"""
    h = S["h"]; c = S["c"]
    county = h["county"]
    nc = len(c["cprov"])
    kou = h["kou"].astype(np.float64)
    wt = h["wt"].astype(np.float64)
    st = h["status"]
    anger = h["anger"].astype(np.float64)
    kw = kou * wt
    live = (st == ST_ZAI) | (st == ST_LIU)

    den = np.bincount(county, weights=kw * live, minlength=nc)
    liu = np.divide(np.bincount(county, weights=kw * (st == ST_LIU), minlength=nc),
                    den, out=np.zeros(nc, dtype=np.float64), where=den > 0)
    ang = np.divide(np.bincount(county, weights=kw * live * anger, minlength=nc),
                    den, out=np.zeros(nc, dtype=np.float64), where=den > 0)

    cand = (liu > par("rev_liu")) & (ang > par("rev_anger")) & (den > 0)
    p_rev = float(par("rev_p"))
    p_join = float(par("rev_join"))
    out = []
    for ci in np.flatnonzero(cand):
        if p_rev <= 0.0:
            continue
        if p_rev < 1.0 and ctx["rng"].random() >= p_rev:
            continue
        m = (county == ci) & ((st == ST_ZAI) | (st == ST_LIU)) & (anger > p_join)
        if not m.any():
            continue
        pop = float(np.dot(kou[m], wt[m])) / 1e4
        if pop <= 0.0:
            continue
        st[m] = ST_LUAN
        pi_ = int(h["prov"][np.flatnonzero(m)[0]])
        out.append((pi_, int(ci), round(pop, 4)))

    h["status"] = st.astype(H_COLS["status"])
    ctx["revolt"] = out


def disband(S, w, ctx):
    """T5 平定：本省有从乱户，但账本 active 中已无「某省民变」(k=rebel) → 散为流民，不满降 rev_calm。"""
    h = S["h"]
    st = h["status"]
    rebel_t = {e.get("t") for e in (w.get("active") or []) if e.get("k") == "rebel"}
    calm = float(par("rev_calm"))
    for i, pname in enumerate(PROVS3):
        m = (h["prov"] == i) & (st == ST_LUAN)
        if not m.any() or (pname + "民变") in rebel_t:
            continue
        home_ok = (h["land_real"] > 0) | (h["landlord"] >= 0)      # 我改：有田或仍有田主的回籍复业，其余为流民
        st[m & home_ok] = ST_ZAI; st[m & ~home_ok] = ST_LIU
        a = h["anger"][m].astype(np.float64) - calm
        h["anger"][m] = np.clip(a, 0.0, 100.0).astype(H_COLS["anger"])
    h["status"] = st.astype(H_COLS["status"])
