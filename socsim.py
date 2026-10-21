# -*- coding: utf-8 -*-
"""X朝 社会模拟层（ABM）· P1 骨架。设计见 socsim_spec.md / 社会模拟方案.md。
只在 world.json 有 "abm" 键时由 sim.py 惰性导入；依赖 numpy。
约定：户级存量按「一户」记（石/两/亩），汇总时乘 wt 再 /1e4 成 万石/万两/万口。
标「游戏假设」的参数是调参用的数，不是史料数字。
"""
import hashlib, io, os, time
import numpy as np

VERSION = 1
PROVS3 = ("北直隶", "浙江", "宣大")
KINDS = ("自耕农", "佃户", "地主", "士绅", "庄田主", "军户", "商人", "胥吏")
ZG, DIAN, DIZHU, SHEN, ZHUANG, JUN, SHANG, LI = range(8)
XUN_PER_YEAR = 36

# ---------------- 参数表（名: (默认, 下限, 上限, 单位, 游戏假设?)）；省别参数为三元组 北直隶/浙江/宣大 ----------------
PARAM = {
    "kou_per_hh":   (5.0, 4.0, 6.0, "口/户", True),
    "n_county":     ((15, 15, 8), 4, 40, "县/省", True),
    "kind_share":   (((45, 35, 6, 2, 0.5, 8, 2, 1.5),
                      (40, 42, 7, 3, 0.2, 3, 4, 0.8),
                      (10, 15, 3, 1, 0.5, 65, 4, 1.5)), 0, 100, "%（按户类 KINDS 次序）", True),
    "land_real":    (((20, 10, 25), (0, 0, 0), (60, 40, 60), (150, 100, 120), (400, 250, 300),
                      (25, 12, 30), (5, 3, 5), (5, 3, 5)), 0, 5000, "亩/户（户类×省）", True),
    "self_till":    (((20, 10, 20)), 0, 100, "亩/户 地主自种", True),
    "reg_ratio":    ((0.95, 1.0, 0.85, 0.6, 0.0, 0.0, 1.0, 1.0), 0.0, 1.0, "黄册登记/实田（户类）", True),
    "yield_mu":     ((1.0, 2.0, 0.6), 0.3, 4.0, "石/亩/年（原粮）", True),
    "yield_spread": (0.15, 0.0, 0.4, "县间亩产 ±比例", True),
    "price0":       ((0.6, 0.7, 0.9), 0.2, 3.0, "两/石（P1 固定县价）", True),
    "summer_share": ((0.4, 0.3, 0.3), 0.0, 0.7, "夏收占全年产量", True),
    "seed_cost":    (0.10, 0.0, 0.3, "毛产比例", True),
    "rent_rate":    (0.5, 0.3, 0.7, "佃户毛产交租比例", True),
    "tun_rate":     (0.2, 0.0, 0.5, "军户屯粮/毛产", True),
    "side_income":  (0.7, 0.0, 3.0, "石/口/年 副业（折银按县价）", True),
    "merchant_inc": (12.0, 0.0, 100.0, "两/户/年", True),
    "xuli_inc":     (3.0, 0.0, 30.0, "两/户/年（另加浮收）", True),
    "food_need":    (2.6, 1.8, 3.6, "石/口/年", True),
    "grain0_months":(6.0, 1.0, 12.0, "初始存粮=几个月口粮×U(0.6,1.4)", True),
    "silver0":      ((2, 0.5, 30, 80, 300, 1, 60, 10), 0, 1000, "两/户 初始银（户类）×U(0.5,1.5)", True),
    "summer_tax":   (0.3, 0.0, 1.0, "夏税占田赋年额", False),
    "fushou":       (0.10, 0.0, 0.3, "胥吏浮收/实纳", True),
    "keep_food":    (0.5, 0.0, 1.0, "纳税时保留到下次收获口粮的比例", True),
    "junyao_ding":  (0.3, 0.0, 2.0, "两/丁/年 均徭杂泛折银", True),
    "lijia_duty":   (1.5, 0.0, 10.0, "两/户/年 当年当甲户里甲正役折银", True),
    "exempt_shen":  (0.6, 0.0, 1.0, "士绅优免役比例（开局旧例待考）", True),
    "anger_noise":  (8.0, 0.0, 20.0, "不满初值噪声 sd", True),
    "anger_kind":   ((0, 5, 0, -15, -20, 0, -5, 0), -40, 40, "不满初值按户类偏移", True),
    "anger_eq":     (45.0, 20.0, 70.0, "不满回归点（≈账本民心 55）", True),
    "anger_relax":  (0.03, 0.0, 0.2, "每旬向回归点回落比例", True),
    "anger_hunger": (20.0, 0.0, 60.0, "每旬 × 未满足口粮比例", True),
    "anger_arrear": (1.5, 0.0, 10.0, "征期内有欠，每旬", True),
    "anger_corvee": (0.5, 0.0, 10.0, "役银未交，每旬", True),
    "hung_alpha":   (0.3, 0.05, 1.0, "饥饿指数滑动平均权重", False),
    "famine_hung":  (0.2, 0.05, 0.9, "hung 超过此值计为饥民", True),
    "min_famine_k": (30.0, 0.0, 100.0, "民心 = 100 − 平均不满 − k×饥民率", True),
    "min_cap":      (3, 1, 10, "每旬民心增量封顶 ±", True),
    "c0":           ((0.93, 0.91, 0.92), 0.5, 1.0, "目标实征率（第 0 年）", True),
    "coef_lo":      (0.4, 0.2, 0.7, "完纳系数下限", True),
    "coef_hi":      (1.1, 1.0, 1.3, "完纳系数上限", True),
    "zai_county":   ((0.3, 0.6), 0.0, 1.0, "灾旗时受灾县比例 U(a,b)", True),
    "zai_cut":      ((0.3, 0.6), 0.0, 0.9, "受灾县减产 U(a,b)", True),
    "pay_prop":     ((0.95, 0.95, 0.85, 0.5, 1.0, 1.0, 0.9, 0.7), 0.3, 1.0, "当期田赋肯交比例（户类；豪强拖欠）", True),
    "arrear_collect": (0.03, 0.0, 0.5, "征期每旬追缴旧欠比例", True),
    "arrear_writeoff": (0.02, 0.0, 0.1, "旧欠每旬豁免/坏账比例", True),
    "grain_rot":    (0.003, 0.0, 0.02, "存粮每旬损耗（≈10%/年）", True),
    "export_keep":  (1.5, 0.5, 5.0, "存粮超过几年口粮的部分外卖", True),
    "export_rate":  (0.1, 0.0, 0.5, "超额存粮每旬外卖比例（按县价×0.9 得银）", True),
    "lizhang_duty": (0.5, 0.0, 5.0, "两/户/年 里长户每年均摊的里甲役折银", True),
}
def par(k): return PARAM[k][0]

# 户级列（名 → dtype）；P1 用到的与 P2 起才用的都在此，存档格式固定
H_COLS = {"prov": np.int8, "kind": np.int8, "kou": np.int8, "ding": np.int8, "li": np.int16, "jia": np.int8,
          "home": np.int16, "county": np.int16, "landlord": np.int32, "land_reg": np.float32, "land_real": np.float32,
          "till": np.float32, "grain": np.float32, "silver": np.float32, "debt": np.float32, "creditor": np.int32,
          "arrear": np.float32, "anger": np.float32, "hung": np.float32, "exempt": np.float32, "status": np.int8,
          "wt": np.float32}
C_COLS = {"cprov": np.int8, "yield": np.float32, "price": np.float32, "disaster": np.float32}
# 省级（长度 3 或 3×36）：滚动一年应纳/实纳、民心基线、税率等
G_KEYS = ("due_hist", "paid_hist", "min_prev", "base_coef", "c0", "tax_rate", "stats", "turn", "version")

# ---------------- 工具 ----------------
def rng_for(w, tag="step"):
    h = hashlib.sha256(("abm|%s|%s|%d" % (w["seed"], tag, w["turn"])).encode()).digest()
    return np.random.default_rng(int.from_bytes(h[:8], "little"))

def month_of(turn):
    """turn → (月 1–12, 旬 0–2, 年内旬号 0–35)。第 0 回合 = 嘉靖元年正月上旬。"""
    return (turn // 3) % 12 + 1, turn % 3, turn % XUN_PER_YEAR

def harvest_share(S, month):
    """本旬各省收获占全年比例（长度 3）：夏收五月三旬、秋收九月三旬，均分到 3 旬。"""
    ss = np.array(par("summer_share"), dtype=np.float64)
    if month == 5: return ss / 3.0
    if month == 9: return (1.0 - ss) / 3.0
    return np.zeros(3)

def tax_share(month):
    """本旬应纳占田赋年额比例（全省同）：夏税六–八月 9 旬，秋粮十–十二、正、二月 15 旬。"""
    st = par("summer_tax")
    if month in (6, 7, 8): return st / 9.0
    if month in (10, 11, 12, 1, 2): return (1.0 - st) / 15.0
    return 0.0

def months_to_harvest(month):
    """离下次收获（五月或九月）还有几个月（含本月未收部分，近似）。"""
    nxt = [m for m in (5, 9, 17) if m >= month]
    return float(nxt[0] - month) + 0.5 if month not in (5, 9) else 0.5

# ---------------- 存取（一份快照的一半；另一半是 world.json） ----------------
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
        raise SystemExit("ABM 状态与 world.json 回合不符（npz 第%d回合，world 第%d回合）；可 undo 回到上一份一致快照" % (int(S["g"]["turn"]), w["turn"]))
    return S

# ---------------- 初始化 ----------------
def init(w, n=30000):
    """建 n 户代表户；写 w["abm"]、w["soc"]；返回状态 S。各省民心/完纳系数初值与账本当时一致（构造保证）。"""
    rng = rng_for(w, "init")
    S = {"h": {}, "c": {}, "g": {}}
    init_households(S, w, n, rng)
    g = S["g"]
    mins = np.array([w["prov"][p]["min"] for p in PROVS3], dtype=np.float64)
    g["base_coef"] = 0.7 + mins / 200.0
    g["c0"] = np.array(par("c0"), dtype=np.float64)
    g["min_prev"] = mins.copy()
    # 每亩税率：田赋年额（万两→两）按黄册田摊
    h = S["h"]; reg = np.bincount(h["prov"], weights=h["land_reg"].astype(np.float64) * h["wt"], minlength=3)
    tax = np.array([w["prov"][p]["tax"] for p in PROVS3], dtype=np.float64) * 1e4
    g["tax_rate"] = np.where(reg > 0, tax / np.maximum(reg, 1e-9), 0.0)
    # 环形缓冲按 c0 预填：第 0 回合滚动实征率 = c0 → 完纳系数 = 账本初值
    prof = np.array([tax_share(month_of(t)[0]) for t in range(XUN_PER_YEAR)])
    g["due_hist"] = np.outer(tax, prof)
    g["paid_hist"] = g["due_hist"] * g["c0"][:, None]
    g["stats"] = np.zeros((3, 6))
    g["turn"] = np.array(w["turn"]); g["version"] = np.array(VERSION)
    w["abm"] = {"v": VERSION, "n": int(len(h["prov"])), "provs": list(PROVS3)}
    st = aggregate(S)
    w["soc"] = soc_summary(S, w, st, coef=g["base_coef"])
    return S

def init_households(S, w, n, rng):
    """填 S["h"]（H_COLS 全部列，长度≈n）与 S["c"]（C_COLS）。规则见 socsim_spec.md §4。"""
    nk = len(KINDS)
    nprov = len(PROVS3)

    # ---- 1. 按省户数分配代表户；wt = 实际户数 / 代表户数 ----
    hh_real = np.array([float(w["prov"][p]["pop"]) * 1e4 / float(par("kou_per_hh"))
                        for p in PROVS3], dtype=np.float64)
    share = hh_real / hh_real.sum()
    ns = np.rint(share * n).astype(np.int64)
    ns[int(np.argmax(hh_real))] += int(n - ns.sum())  # 取整余数给最大省
    prov = np.repeat(np.arange(nprov, dtype=np.int8), ns)
    wt_prov = (hh_real / np.maximum(ns, 1)).astype(np.float32)
    wt = wt_prov[prov]

    # ---- 2. 县：每省若干县，户均匀分到本省各县 ----
    nc_prov = np.asarray(par("n_county"), dtype=np.int64)
    cprov = np.repeat(np.arange(nprov, dtype=np.int8), nc_prov)
    cstart = np.concatenate(([0], np.cumsum(nc_prov)[:-1])).astype(np.int64)
    C = int(nc_prov.sum())
    county = np.empty(n, dtype=np.int16)
    for i in range(nprov):
        m = prov == i
        county[m] = cstart[i] + rng.integers(0, nc_prov[i], int(m.sum()))
    home = county.copy()

    # ---- 3. 户类 ----
    kind = np.empty(n, dtype=np.int8)
    ks = np.asarray(par("kind_share"), dtype=np.float64)
    for i in range(nprov):
        m = prov == i
        p = ks[i] / ks[i].sum()
        kind[m] = rng.choice(nk, size=int(m.sum()), p=p).astype(np.int8)

    # ---- 4. 口、丁 ----
    kou = np.clip(rng.poisson(4.0, size=n) + 1, 2, 9).astype(np.int8)
    ding = np.maximum(1, np.rint(0.3 * kou)).astype(np.int8)

    # ---- 5. 实田、自种、佃种、田主 ----
    land_tab = np.asarray(par("land_real"), dtype=np.float64)  # [kind, prov]
    land_real = land_tab[kind, prov] * rng.uniform(0.7, 1.3, size=n)
    land_real[kind == DIAN] = 0.0
    till = np.zeros(n, dtype=np.float64)
    self_till = np.asarray(par("self_till"), dtype=np.float64)

    m_zg = kind == ZG
    m_dz = kind == DIZHU
    m_jun = kind == JUN
    m_shang = kind == SHANG
    m_li = kind == LI
    till[m_zg] = land_real[m_zg]
    till[m_jun] = land_real[m_jun]
    till[m_shang] = land_real[m_shang]
    till[m_li] = land_real[m_li]
    # 地主自种以省参数为准，且不超过实田；士绅、庄田主不自种
    till[m_dz] = np.minimum(self_till[prov[m_dz]], land_real[m_dz])

    rent = np.zeros(n, dtype=np.float64)
    rent[m_dz] = land_real[m_dz] - till[m_dz]
    m_sz = (kind == SHEN) | (kind == ZHUANG)
    rent[m_sz] = land_real[m_sz]

    landlord = np.full(n, -1, dtype=np.int32)
    for c in range(C):
        ten = np.flatnonzero((county == c) & (kind == DIAN))
        if ten.size == 0:
            continue
        rt = np.flatnonzero((county == c) & (rent > 1e-9))
        total = rent[rt].sum()
        if total <= 0:
            continue  # 本县无出租田：佃户 till=0、landlord=-1
        dw = ding[ten].astype(np.float64)
        till[ten] = total * dw / dw.sum()
        lw = rent[rt]
        landlord[ten] = rng.choice(rt, size=ten.size, replace=True, p=lw / lw.sum()).astype(np.int32)

    # ---- 6. 黄册登记田 ----
    reg_ratio = np.asarray(par("reg_ratio"), dtype=np.float64)
    land_reg = land_real * reg_ratio[kind]

    # ---- 7. 初始存粮与银 ----
    grain = (kou.astype(np.float64) * float(par("food_need")) / 12.0 * float(par("grain0_months"))
             * rng.uniform(0.6, 1.4, size=n))
    silver0 = np.asarray(par("silver0"), dtype=np.float64)
    silver = silver0[kind] * rng.uniform(0.5, 1.5, size=n)

    # ---- 8. 里甲：县内随机次序，110 户一里；前 10 户为里长户 jia=-1 ----
    li = np.zeros(n, dtype=np.int16)
    jia = np.zeros(n, dtype=np.int8)
    li_base = 0
    for c in range(C):
        idx = np.flatnonzero(county == c)
        seq = idx[rng.permutation(idx.size)]
        L = seq.size
        g = np.arange(L, dtype=np.int64) // 110
        pos = np.arange(L, dtype=np.int64) % 110
        li[seq] = li_base + g
        jia[seq] = np.where(pos < 10, -1, (pos - 10) // 10)
        li_base += int((L + 109) // 110)

    # ---- 9. 优免与其余初值 ----
    exempt = np.where(kind == SHEN, float(par("exempt_shen")), 0.0)
    debt = np.zeros(n, dtype=np.float32)
    creditor = np.full(n, -1, dtype=np.int32)
    arrear = np.zeros(n, dtype=np.float32)
    hung = np.zeros(n, dtype=np.float32)
    status = np.zeros(n, dtype=np.int8)

    # ---- 10. 不满：省内按口×wt 加权对齐账本民心 ----
    anger = np.empty(n, dtype=np.float64)
    anger_kind = np.asarray(par("anger_kind"), dtype=np.float64)
    noise_sd = float(par("anger_noise"))
    for i, pname in enumerate(PROVS3):
        m = prov == i
        a = rng.normal(0.0, noise_sd, int(m.sum())) + anger_kind[kind[m]]
        wgt = kou[m].astype(np.float64) * wt_prov[i]
        target = 100.0 - float(w["prov"][pname]["min"])
        a += target - np.dot(wgt, a) / wgt.sum()
        a = np.clip(a, 0.0, 100.0)
        for _ in range(3):
            a = np.clip(a + (target - np.dot(wgt, a) / wgt.sum()), 0.0, 100.0)
        anger[m] = a

    # ---- 11. 按固定列定义与 dtype 写入 ----
    cols = {"prov": prov, "kind": kind, "kou": kou, "ding": ding, "li": li, "jia": jia,
            "home": home, "county": county, "landlord": landlord, "land_reg": land_reg,
            "land_real": land_real, "till": till, "grain": grain, "silver": silver,
            "debt": debt, "creditor": creditor, "arrear": arrear, "anger": anger,
            "hung": hung, "exempt": exempt, "status": status, "wt": wt}
    S["h"] = {k: np.asarray(cols[k], dtype=dt) for k, dt in H_COLS.items()}

    ymu = np.asarray(par("yield_mu"), dtype=np.float64)
    spread = float(par("yield_spread"))
    price0 = np.asarray(par("price0"), dtype=np.float64)
    ccols = {"cprov": cprov,
             "yield": ymu[cprov] * (1.0 + rng.uniform(-spread, spread, size=C)),
             "price": price0[cprov],
             "disaster": np.zeros(C, dtype=np.float32)}
    S["c"] = {k: np.asarray(ccols[k], dtype=dt) for k, dt in C_COLS.items()}

# ---------------- 每旬 ----------------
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

def production(S, ctx):
    """①② 收获、种子、地租（佃→田主，bincount）、屯粮、副业与商/吏固定收入。见 spec §5。"""
    h = S["h"]; c = S["c"]
    prov = h["prov"]; county = h["county"]; kind = h["kind"]
    N = len(prov)
    kou = h["kou"].astype(np.float64)
    wt = h["wt"]

    # ---- ① 收获：本旬毛产（非收获旬 hs 全 0，以下收获部分自然为 0）----
    hs = harvest_share(S, ctx["month"])                       # 长度 3，按省
    gross = np.zeros(N, dtype=np.float64)
    if hs.any():
        gross = (h["till"].astype(np.float64) * c["yield"].astype(np.float64)[county]
                 * hs[prov] * (1.0 - c["disaster"].astype(np.float64)[county]))

    # ---- ② 种子、地租、屯粮：净产入本户 grain；佃租按 bincount 汇总到田主 ----
    net = gross * (1.0 - par("seed_cost"))
    m_dian = (kind == DIAN) & (h["landlord"] >= 0)
    rent = np.where(m_dian, gross * par("rent_rate"), 0.0)
    net -= rent
    m_jun = kind == JUN
    net -= np.where(m_jun, gross * par("tun_rate"), 0.0)       # 屯粮出模型
    add = np.maximum(net, 0.0)                                 # 净产不得为负
    if m_dian.any():
        add += np.bincount(h["landlord"][m_dian], weights=rent[m_dian], minlength=N)
    h["grain"] = (h["grain"].astype(np.float64) + add).astype(H_COLS["grain"])

    # ---- 副业（每旬，士绅/庄田主无）与商、吏固定收入 ----
    no_side = (kind == SHEN) | (kind == ZHUANG)
    side = np.where(no_side, 0.0, kou * par("side_income") / XUN_PER_YEAR)   # 石
    silver_add = side * c["price"].astype(np.float64)[county]                 # 折银按县价
    silver_add += np.where(kind == SHANG, par("merchant_inc") / XUN_PER_YEAR, 0.0)
    silver_add += np.where(kind == LI, par("xuli_inc") / XUN_PER_YEAR, 0.0)
    h["silver"] = (h["silver"].astype(np.float64) + silver_add).astype(H_COLS["silver"])

    # ---- 调试：各省本旬毛产（万石，乘 wt/1e4）----
    ctx["prod"] = np.bincount(prov, weights=gross * wt.astype(np.float64), minlength=3) / 1e4

def _spend_silver_then_grain(silver, grain, keep, price, amount):
    """按「先银后粮」支付 amount（两），粮只卖出超过 keep 的部分；返回支付后的银、粮。"""
    use_s = np.minimum(silver, amount)
    silver = silver - use_s
    rest = amount - use_s
    sell = np.divide(rest, price, out=np.zeros_like(rest), where=price > 0)
    sell = np.minimum(sell, np.maximum(grain - keep, 0.0))
    return silver, grain - sell

def taxes(S, ctx):
    """③ 田赋（夏税/秋粮分旬）、旧欠、浮收→胥吏、均徭杂泛与里甲正役折银；记 g due_hist/paid_hist[:, yi]。见 spec §5。
    须在 S["h"] 上留下本旬临时列 _arrear_flag、_corvee_unpaid（bool，供 update_anger 用）。"""
    h = S["h"]; c = S["c"]; g = S["g"]
    prov = h["prov"]; county = h["county"]; kind = h["kind"]
    N = len(prov)
    wt = h["wt"].astype(np.float64)
    kou = h["kou"].astype(np.float64)
    silver = h["silver"].astype(np.float64)
    grain = h["grain"].astype(np.float64)
    arrear_old = h["arrear"].astype(np.float64)
    price = c["price"].astype(np.float64)[county]
    share = tax_share(ctx["month"])
    keep = (par("keep_food") * kou * par("food_need") / 12.0
            * months_to_harvest(ctx["month"]))
    f = par("fushou")

    # ---- 田赋本旬应纳；非征期不追旧欠 ----
    if share > 0.0:
        due = (h["land_reg"].astype(np.float64)
               * g["tax_rate"].astype(np.float64)[prov] * share)
        owed = due + arrear_old
        liq = silver + np.maximum(grain - keep, 0.0) * price
        want = due * np.asarray(par("pay_prop"))[kind] + arrear_old * par("arrear_collect")  # 豪强拖欠：只交一部分
        pay = np.minimum(np.minimum(want, owed), liq / (1.0 + f))
        outlay = pay * (1.0 + f)
    else:
        due = np.zeros(N, dtype=np.float64)
        pay = np.zeros(N, dtype=np.float64)
        outlay = np.zeros(N, dtype=np.float64)

    silver, grain = _spend_silver_then_grain(silver, grain, keep, price, outlay)

    # ---- 浮收：按县汇总，平均分给本县胥吏；无胥吏则损耗 ----
    fushou = pay * f
    ncounty = len(c["cprov"])
    county_fushou = np.bincount(county, weights=fushou, minlength=ncounty)
    li_mask = kind == LI
    li_count = np.bincount(county[li_mask], minlength=ncounty)
    li_add = np.divide(county_fushou, li_count,
                       out=np.zeros_like(county_fushou), where=li_count > 0)
    silver = silver + np.where(li_mask, li_add[county], 0.0)

    # ---- 逋欠：征期按本旬结算；非征期保留旧欠不动 ----
    if share > 0.0:
        arrear = np.maximum(owed - pay, 0.0)
    else:
        arrear = arrear_old
    arrear = arrear * (1.0 - par("arrear_writeoff"))
    # 催比只落在「想交而交不出」的户（被逼）；豪强有意拖欠不算
    h["_arrear_flag"] = (share > 0.0) & (pay < np.minimum(want, owed) - 0.01) if share > 0.0 else np.zeros(N, dtype=bool)

    # ---- 记账：本旬实际应纳/实纳（两，跨省乘 wt 汇总）----
    g["due_hist"][:, ctx["yi"]] = np.bincount(
        prov, weights=due * wt, minlength=3).astype(g["due_hist"].dtype)
    g["paid_hist"][:, ctx["yi"]] = np.bincount(
        prov, weights=pay * wt, minlength=3).astype(g["paid_hist"].dtype)

    # ---- 役：田赋之后，用剩余可动用财力；先银后粮；交不出不累计 ----
    ding = h["ding"].astype(np.float64)
    jia = h["jia"]
    junyao = ding * par("junyao_ding") / XUN_PER_YEAR
    cur_jia = (ctx["turn"] // XUN_PER_YEAR) % 10
    lijia = np.where(jia == cur_jia, par("lijia_duty") / XUN_PER_YEAR, 0.0)
    lijia = np.where(jia == -1, par("lizhang_duty") / XUN_PER_YEAR, lijia)
    corvee = (junyao + lijia) * (1.0 - h["exempt"].astype(np.float64))
    corvee = np.where((kind == ZHUANG) | (kind == JUN), 0.0, corvee)
    liq2 = silver + np.maximum(grain - keep, 0.0) * price
    corvee_pay = np.minimum(np.maximum(corvee, 0.0), liq2)
    silver, grain = _spend_silver_then_grain(silver, grain, keep, price, corvee_pay)
    h["_corvee_unpaid"] = (corvee - corvee_pay) > 0.001

    # ---- 写回（保持 H_COLS 的 dtype）----
    h["silver"] = silver.astype(H_COLS["silver"])
    h["grain"] = grain.astype(H_COLS["grain"])
    h["arrear"] = arrear.astype(H_COLS["arrear"])

def consume(S, ctx):
    """⑤ 口粮：自家粮→县内按固定价向余粮户买（比例清算）→未满足比例；更新 hung；留临时列 _unmet（0–1）。"""
    h = S["h"]; c = S["c"]
    county = h["county"]
    ncounty = len(c["cprov"])
    kou = h["kou"].astype(np.float64)
    need = kou * float(par("food_need")) / XUN_PER_YEAR          # 石/旬
    grain = h["grain"].astype(np.float64)
    silver = h["silver"].astype(np.float64)
    price = c["price"].astype(np.float64)[county]                 # 两/石（P1 固定）

    # ---- 先吃自家粮 ----
    eat = np.minimum(grain, need)
    grain = grain - eat
    deficit = need - eat

    # ---- 余粮（吃后超过「到下次收获口粮」的部分）----
    reserve = kou * float(par("food_need")) / 12.0 * months_to_harvest(ctx["month"])
    surplus = np.maximum(grain - reserve, 0.0)

    # ---- 缺粮户可买量（银 > 0 才买）----
    dem = np.minimum(deficit, np.divide(silver, price, out=np.zeros_like(silver), where=price > 0))

    # ---- 县内供需按比例清算 ----
    D = np.bincount(county, weights=dem, minlength=ncounty)
    Sup = np.bincount(county, weights=surplus, minlength=ncounty)
    traded = np.minimum(D, Sup)
    buy_frac = np.divide(traded, D, out=np.zeros_like(D), where=D > 0)
    sell_frac = np.divide(traded, Sup, out=np.zeros_like(Sup), where=Sup > 0)
    buy = dem * buy_frac[county]          # 石，买来即吃
    sell = surplus * sell_frac[county]    # 石

    # ---- 银货两讫：买方银−，卖方粮−银+ ----
    silver = silver - buy * price
    grain = grain - sell
    silver = silver + sell * price

    # ---- 未满足比例与饥饿指数 ----
    unmet = np.clip(np.divide(deficit - buy, need, out=np.zeros_like(need), where=need > 0), 0.0, 1.0)
    alpha = float(par("hung_alpha"))
    hung = (1.0 - alpha) * h["hung"].astype(np.float64) + alpha * unmet

    # ---- 写回并留临时列 ----
    h["_unmet"] = unmet
    # 存粮损耗与外卖（P1 简化的出口/城市需求；P2 由县际市场取代）
    grain = grain * (1.0 - par("grain_rot"))
    exc = np.maximum(grain - par("export_keep") * kou * par("food_need"), 0.0) * par("export_rate")
    grain = grain - exc; silver = silver + exc * price * 0.9
    h["grain"] = grain.astype(H_COLS["grain"])
    h["silver"] = silver.astype(H_COLS["silver"])
    h["hung"] = hung.astype(H_COLS["hung"])

def update_anger(S, ctx):
    h = S["h"]
    a = h["anger"].astype(np.float64)
    a += par("anger_hunger") * h.pop("_unmet", 0.0)
    a += par("anger_arrear") * h.pop("_arrear_flag", False)
    a += par("anger_corvee") * h.pop("_corvee_unpaid", False)
    a -= par("anger_relax") * (a - par("anger_eq"))
    h["anger"] = np.clip(a, 0, 100).astype(np.float32)

# ---------------- 汇总与回写 ----------------
def aggregate(S):
    """⑨ 按省加权：平均不满（按口）、饥民率（按口）、户均存粮、欠赋（万两）、ABM 民心。"""
    h = S["h"]; p = h["prov"]; kw = h["kou"].astype(np.float64) * h["wt"]
    kou = np.bincount(p, weights=kw, minlength=3)
    ang = np.bincount(p, weights=kw * h["anger"], minlength=3) / kou
    fam = np.bincount(p, weights=kw * (h["hung"] > par("famine_hung")), minlength=3) / kou
    hh = np.bincount(p, weights=h["wt"].astype(np.float64), minlength=3)
    grain = np.bincount(p, weights=h["grain"].astype(np.float64) * h["wt"], minlength=3) / hh
    arrear = np.bincount(p, weights=h["arrear"].astype(np.float64) * h["wt"], minlength=3) / 1e4
    return {"anger": ang, "famine": fam, "grain_hh": grain, "arrear": arrear, "pop": kou / 1e4,
            "min_abm": 100.0 - ang - par("min_famine_k") * fam}

def soc_summary(S, w, st, coef, rate=None):
    """world.json 的 soc 键（≤300 字节）：各省 完纳系数/饥民%/平均不满/欠赋万两。"""
    rate = rate if rate is not None else S["g"]["c0"]
    return {"t": w["turn"], "征": [round(float(x), 3) for x in rate], "饥": [round(float(x) * 100, 1) for x in st["famine"]],
            "怨": [round(float(x), 1) for x in st["anger"]], "欠": [round(float(x), 1) for x in st["arrear"]]}
