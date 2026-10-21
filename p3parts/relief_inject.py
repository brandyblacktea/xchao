from socsim import *


def _relief_inject_prov_wt(h, pi):
    """本省代表户的 wt（同省内相同；空省回落到 1）。"""
    m = h["prov"] == pi
    return float(h["wt"][m][0]) if m.any() else 1.0


def relief_inject(S, w, ctx):
    """T-c 赈灾落点：inj 粮入县市场，银给本省饥户；删 w["abm"]["inj"]，记 ctx["relief"]。"""
    h = S["h"]; c = S["c"]
    nc = len(c["cprov"])
    relief = np.zeros(3, dtype=np.float64)
    inj = (w.get("abm") or {}).get("inj")
    if not inj:
        ctx["relief"] = relief
        return

    prov = h["prov"].astype(np.int64)
    county = h["county"].astype(np.int64)
    status = h["status"]
    hung = h["hung"].astype(np.float64)
    kw = h["kou"].astype(np.float64) * h["wt"].astype(np.float64)
    live = (status == ST_ZAI) | (status == ST_LIU)
    cprov = c["cprov"].astype(np.int64)

    for name, q in inj.items():
        if name not in PROVS3:
            continue
        pi = PROVS3.index(name)
        grain = max(0.0, float(q.get("g", 0.0)))
        silver = max(0.0, float(q.get("s", 0.0)))
        wt = _relief_inject_prov_wt(h, pi)
        pm = prov == pi
        pcm = cprov == pi

        # ---- 粮：按县 hungry 在籍+流民口数分到县市场；全零则按在籍+流民口数 ----
        if grain > 0.0:
            sel = live & (hung > 0.1) & pm
            cw = np.bincount(county[sel], weights=kw[sel], minlength=nc)
            cw = np.where(pcm, cw, 0.0)
            if cw.sum() <= 0.0:
                sel = live & pm
                cw = np.bincount(county[sel], weights=kw[sel], minlength=nc)
                cw = np.where(pcm, cw, 0.0)
            if cw.sum() <= 0.0:
                cw = pcm.astype(np.float64)          # 无口可依时均分到本省各县
            if cw.sum() > 0.0:
                add = (grain / wt) * cw / cw.sum()
                c["mstock"] = (c["mstock"].astype(np.float64) + add).astype(C_COLS["mstock"])

        # ---- 银：平均发给本省在籍/流民饥户；无则给银最少的 10% ----
        if silver > 0.0:
            elig = pm & live & (hung > 0.05)
            idx = np.flatnonzero(elig)
            if idx.size == 0:
                idxp = np.flatnonzero(pm)
                if idxp.size:
                    k = max(1, int(round(0.1 * idxp.size)))
                    order = np.argsort(h["silver"][idxp].astype(np.float64), kind="stable")
                    idx = idxp[order[:k]]
            if idx.size:
                sv = h["silver"].astype(np.float64)
                sv[idx] += silver / wt / idx.size
                h["silver"] = np.maximum(sv, 0.0).astype(H_COLS["silver"])

        relief[pi] += grain + silver

    del w["abm"]["inj"]
    ctx["relief"] = relief
