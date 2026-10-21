from socsim import *


# 清丈涉及的户类（契约 T-a）：自耕农、地主、士绅、商人、胥吏
_POLICY_APPLY_QZ_KINDS = (ZG, DIZHU, SHEN, SHANG, LI)


def _policy_apply_pis(p):
    """政令的 p 字段 → 省号列表；兼容省名、省号与“三省/全国”。"""
    if isinstance(p, (int, np.integer)):
        pi = int(p)
        return [pi] if 0 <= pi < 3 else []
    if p in PROVS3:
        return [PROVS3.index(p)]
    if p in ("三省", "全国", None):
        return [0, 1, 2]
    return []


def _policy_apply_qingzhang(S, pi, v, t, qz_gain):
    """T-a 清丈：先退士绅诡寄多挂的黄册田，再把本省在籍相关户 land_reg 拉向 land_real。"""
    h = S["h"]
    prov = h["prov"].astype(np.int64)
    county = h["county"].astype(np.int64)
    kind = h["kind"].astype(np.int64)
    status = h["status"].astype(np.int64)
    wt = h["wt"].astype(np.float64)
    land_reg = h["land_reg"].astype(np.float64).copy()
    land_real = h["land_real"].astype(np.float64)
    anger = h["anger"].astype(np.float64)
    old_reg = land_reg.copy()

    inprov = prov == pi
    active = inprov & (status == ST_ZAI)

    # 1) 士绅因诡寄多挂的 land_reg（>land_real）按县退回缺口户
    shen_excess = active & (kind == SHEN) & (land_reg > land_real)
    excess = np.where(shen_excess, land_reg - land_real, 0.0)
    if excess.any():
        nc = len(S["c"]["cprov"])
        exc_c = np.bincount(county, weights=excess, minlength=nc)
        recv = active & (kind != SHEN) & (land_reg < land_real)
        gap = np.where(recv, land_real - land_reg, 0.0)
        gap_c = np.bincount(county, weights=gap, minlength=nc)
        take_c = np.minimum(exc_c, gap_c)
        take_hh = np.divide(take_c[county] * excess, exc_c[county],
                            out=np.zeros_like(land_reg), where=exc_c[county] > 0)
        add_hh = np.divide(take_c[county] * gap, gap_c[county],
                           out=np.zeros_like(land_reg), where=gap_c[county] > 0)
        land_reg = np.maximum(land_reg - take_hh + add_hh, 0.0)

    # 2) 向 target=land_real（各类 qz_ratio 均为 1.0）拉近 step
    eligible = active & np.isin(kind, _POLICY_APPLY_QZ_KINDS)
    step = 1.0 / 18.0 if int(t) < 0 else float(v) / float(max(int(t), 1))
    step = float(np.clip(step, 0.0, 1.0))
    target = land_real
    land_reg = np.where(eligible,
                        land_reg + (target - land_reg) * step,
                        land_reg)
    land_reg = np.maximum(land_reg, 0.0)

    # 3) 黄册田被调高的士绅/地主不满 +qz_anger
    raised = eligible & ((kind == SHEN) | (kind == DIZHU)) & (land_reg > old_reg + 1e-9)
    if raised.any():
        anger[raised] = np.clip(anger[raised] + float(par("qz_anger")), 0.0, 100.0)

    h["land_reg"] = land_reg.astype(H_COLS["land_reg"])
    h["anger"] = anger.astype(H_COLS["anger"])

    # 4) 黄册税额增量（两）：Σ Δland_reg × tax_rate × wt
    g = S.get("g") or {}
    trs = np.asarray(g.get("tax_rate", 0.0), dtype=np.float64).reshape(-1) if "tax_rate" in g else np.zeros(1)
    tr = float(trs[pi] if trs.size > pi else trs[0])
    qz_gain[pi] += float(np.sum((land_reg - old_reg) * tr * wt))


def policy_apply(S, w, ctx):
    """T-a：读 w['abm']['pol']，落实加派/蠲免/清丈/开中/清勾/一条鞭，并推进政令旬数。"""
    h = S["h"]
    prov = h["prov"].astype(np.int64)
    county = h["county"].astype(np.int64)
    kind = h["kind"].astype(np.int64)
    status = h["status"].astype(np.int64)
    arrear = h["arrear"].astype(np.float64)
    anger = h["anger"].astype(np.float64)
    exempt = h["exempt"].astype(np.float64)

    abm = w.get("abm") or {}
    pol = abm.get("pol", {}) or {}

    levy = np.zeros(3, dtype=np.float64)
    juan = np.zeros(3, dtype=np.float64)
    tiaobian = np.zeros(3, dtype=bool)
    qinggou = np.zeros(3, dtype=np.float64)
    qz_gain = np.zeros(3, dtype=np.float64)
    tb_new = np.zeros(3, dtype=bool)
    kaizhong = bool(abm.get("kaizhong"))
    qz_entries = []

    for name, e in list(pol.items()):
        if not isinstance(e, dict):
            continue
        k = e.get("k")
        p = e.get("p")
        if p is None and isinstance(name, str) and ":" in name:
            p = name.split(":", 1)[-1]
        pis = _policy_apply_pis(p)
        v = float(e.get("v", 0.0) or 0.0)
        t = int(e.get("t", -1))
        n = int(e.get("n", 0))
        active = t != 0

        if k == "kaizhong":
            kaizhong = True

        if not active:
            continue

        for pi in pis:
            if k == "levy":
                levy[pi] += v
            elif k == "juanmian":
                juan[pi] += v
            elif k == "tiaobian":
                tiaobian[pi] = True
            elif k == "qinggou":
                qinggou[pi] += v
            elif k == "qingzhang":
                qz_entries.append((pi, v, t))

            # ---- 一次性效果（该条政令首次生效）----
            if n == 0:
                if k == "juanmian":
                    m_prov = prov == pi
                    arrear[m_prov] *= np.clip(1.0 - v, 0.0, 1.0)
                    m_live = m_prov & ((status == ST_ZAI) | (status == ST_LIU))
                    anger[m_live] = np.maximum(anger[m_live] - 10.0 * v, 0.0)
                elif k == "tiaobian":
                    m_shen = (prov == pi) & (status == ST_ZAI) & (kind == SHEN)
                    exempt[m_shen] *= 0.5
                    anger[m_shen] = np.clip(anger[m_shen] + float(par("tb_shen_once")), 0.0, 100.0)
                    tb_new[pi] = True

        # 持续效果：一条鞭每旬给本省在籍士绅加不满（含首旬）
        if k == "tiaobian":
            for pi in pis:
                m_shen = (prov == pi) & (status == ST_ZAI) & (kind == SHEN)
                anger[m_shen] = np.clip(anger[m_shen] + float(par("tb_shen")), 0.0, 100.0)

    # 先写回一次性效果，再清丈（清丈会在此基础上继续改 anger）
    h["arrear"] = arrear.astype(H_COLS["arrear"])
    h["anger"] = np.clip(anger, 0.0, 100.0).astype(H_COLS["anger"])
    h["exempt"] = exempt.astype(H_COLS["exempt"])
    for pi, v, t in qz_entries:
        _policy_apply_qingzhang(S, pi, v, t, qz_gain)

    ctx["levy"] = levy
    ctx["juan"] = np.clip(juan, 0.0, 1.0)
    ctx["tiaobian"] = tiaobian
    ctx["kaizhong"] = kaizhong
    ctx["qinggou"] = np.clip(qinggou, 0.0, 1.0)
    ctx["qz_gain"] = qz_gain
    ctx["tb_new"] = tb_new

    # ---- 末尾推进 n / t；到期删除 ----
    for name, e in list(pol.items()):
        if not isinstance(e, dict):
            continue
        e["n"] = int(e.get("n", 0)) + 1
        t = int(e.get("t", -1))
        if t > 0:
            t -= 1
            e["t"] = t
            if t <= 0:
                del pol[name]
        elif t == 0:
            del pol[name]
