def save(S, path):
    arrs = {}
    for g in ("h", "c", "g"):
        for k, v in S[g].items():
            if not k.startswith("_"): arrs[g + "_" + k] = np.asarray(v)  # "_" 开头为本旬临时列，不存档
    tmp = path + ".tmp"
    with open(tmp, "wb") as f: np.savez_compressed(f, **arrs)
    os.replace(tmp, path)

def load(path, w):
    if not os.path.exists(path): raise SystemExit("ABM 已开启但缺 %s（请 undo 或 abm off 后重开）" % path)
    S = {"h": {}, "c": {}, "g": {}}
    with np.load(path) as z:
        for k in z.files:
            g, name = k.split("_", 1); S[g][name] = z[k]
    if int(S["g"]["turn"]) != w["turn"]:
        raise SystemExit("ABM 状态与 world.json 回合不符（npz 第%d回合，world 第%d回合）" % (int(S["g"]["turn"]), w["turn"]))
    return S


def step(S, w, notes):
    """跑一旬。由 sim.settle 在结算开头调用（本旬旨意已执行）。返回 {"coef":{省:完纳系数}, "dmin":{省:民心整数增量}}。"""
    t0 = time.perf_counter()
    month, xun, yi = month_of(w["turn"])
    ctx = {"turn": w["turn"], "month": month, "xun": xun, "yi": yi, "rng": rng_for(w),
           "zai": [p in (w["flags"].get("zai") or {}) for p in PROVS3]}
    absorb_ledger_shocks(S, w)
    apply_disaster(S, ctx)
    production(S, ctx)
    taxes(S, ctx)
    consume(S, ctx)
    update_anger(S, ctx)
    st = aggregate(S)
    g = S["g"]
    # 滚动一年实征率 → 完纳系数
    due = g["due_hist"].sum(axis=1); paid = g["paid_hist"].sum(axis=1)
    rate = np.where(due > 0, paid / np.maximum(due, 1e-9), g["c0"])
    coef = np.clip(g["base_coef"] * rate / g["c0"], par("coef_lo"), par("coef_hi"))
    # 民心增量（封顶，取整；余数留到下旬）
    cap = par("min_cap")
    d = np.clip(np.round(st["min_abm"] - g["min_prev"]), -cap, cap)
    g["min_prev"] = g["min_prev"] + d
    g["turn"] = np.array(w["turn"] + 1)
    w["soc"] = soc_summary(S, w, st, coef=coef, rate=rate)
    if os.environ.get("SOCSIM_PROFILE"):
        import sys; sys.stderr.write("socsim.step turn=%d %.1f ms\n" % (w["turn"], (time.perf_counter() - t0) * 1e3))
    return {"coef": {p: round(float(coef[i]), 4) for i, p in enumerate(PROVS3)},
            "dmin": {p: int(d[i]) for i, p in enumerate(PROVS3)}}

def absorb_ledger_shocks(S, w):
    """账本这旬对三省民心的冲击（旨意、事件、叛乱等：账本 min − 上旬 ABM 回写值）折成该省各户不满的等量变化，
    由 ABM 的回落机制慢慢消化（代替被停用的「向 55 回归」）。"""
    g = S["g"]; h = S["h"]
    for i, p in enumerate(PROVS3):
        shock = float(w["prov"][p]["min"]) - float(g["min_prev"][i])
        if shock:
            m = h["prov"] == i
            h["anger"][m] = np.clip(h["anger"][m] - shock, 0, 100)
            g["min_prev"][i] = float(w["prov"][p]["min"])

def apply_disaster(S, ctx):
    """账本 zai 旗 → 该省随机部分县 disaster=U(zai_cut)（每省一次，直到收获后清零）。"""
    c = S["c"]; rng = ctx["rng"]
    a, b = par("zai_county"); ca, cb = par("zai_cut")
    for i, hit in enumerate(ctx["zai"]):
        m = c["cprov"] == i
        if hit and not (c["disaster"][m] > 0).any():
            frac = rng.uniform(a, b)
            sel = m & (rng.random(len(m)) < frac)
            c["disaster"][sel] = rng.uniform(ca, cb, int(sel.sum())).astype(np.float32)
    if ctx["month"] in (5, 9) and ctx["xun"] == 2: c["disaster"][:] = 0  # 收获毕，灾减产只作用于本季

