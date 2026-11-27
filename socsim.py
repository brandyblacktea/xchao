# -*- coding: utf-8 -*-
"""X朝 社会模拟层（ABM）· P2 机制层（市场、借贷兼并、诡寄投献、迁徙、民变、宣大军需）。设计见 socsim_spec.md / 社会模拟方案.md。
只在 world.json 有 "abm" 键时由 sim.py 惰性导入；依赖 numpy。
约定：户级存量按「一户」记（石/两/亩），汇总时乘 wt 再 /1e4 成 万石/万两/万口。
标「游戏假设」的参数是调参用的数，不是史料数字。
"""
import hashlib, io, os, time
import numpy as np

VERSION = 2
ST_ZAI, ST_TAO, ST_LIU, ST_LUAN = 0, 1, 2, 3   # 在籍/逃户（离三省）/流民/从乱
LENDERS = (2, 3, 4, 6)          # 地主 士绅 庄田主 商人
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
    "rent_rate":    ((0.5, 0.5, 0.4), 0.3, 0.7, "佃户毛产交租比例（按省；P4：宣大地瘠租轻）", True),
    "tun_rate":     (0.2, 0.0, 0.5, "军户屯粮/毛产", True),
    "side_income":  (1.0, 0.0, 3.0, "石/口/年 副业（折银按县价；P4 0.7→1.0，佃户常年小亏是十年衰退主因）", True),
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
    # ---- P3 政令 ----（全部游戏假设）
    "qz_anger":     (10.0, 0.0, 50.0, "清丈：黄册田被调高的士绅/地主不满+", True),
    "qg_anger":     (20.0, 0.0, 60.0, "清勾：被勾回军户不满+", True),
    "qg_anger_li":  (3.0, 0.0, 20.0, "清勾：被勾户同里在籍户不满+", True),
    "tb_shen_once": (15.0, 0.0, 50.0, "一条鞭：首旬士绅不满+", True),
    "tb_shen":      (0.3, 0.0, 5.0, "一条鞭：此后每旬士绅不满+", True),
    "kz_salt":      (0.5, 0.0, 5.0, "开中：运司盐银每旬少收（万两，太仓）", True),
    "e02_frac":     (0.3, 0.0, 1.0, "查案E02告成：北直隶庄田可退还佃户的比例", True),
    "army_ration":  (6.0, 2.0, 12.0, "石/兵/年 宣大军需（含马料）", True),
    # ---- P4 平衡 ----（全部游戏假设）
    "levy_anger":   (1.0, 0.0, 10.0, "加派：每旬本省在籍户不满 +此值×加派成数（稳态约 +v×33）", True),
    "crisis_famine":(0.5, 0.0, 2.0, "完纳系数 ×(1 − 此值×饥民率)（危机当旬即见，不等滚动一年）", True),
    "crisis_luan":  (3.0, 0.0, 10.0, "完纳系数 ×(1 − 此值×从乱口/人口)", True),
    "crisis_floor": (0.5, 0.0, 1.0, "危机折减下限", True),
    "relief_direct":(0.6, 0.0, 1.0, "赈粮直放饥户的比例（其余入县市场平粜）", True),
}
def par(k): return PARAM[k][0]

# 户级列（名 → dtype）；P1 用到的与 P2 起才用的都在此，存档格式固定
H_COLS = {"prov": np.int8, "kind": np.int8, "kou": np.int8, "ding": np.int8, "li": np.int16, "jia": np.int8,
          "home": np.int16, "county": np.int16, "landlord": np.int32, "land_reg": np.float32, "land_real": np.float32,
          "till": np.float32, "grain": np.float32, "silver": np.float32, "debt": np.float32, "creditor": np.int32,
          "arrear": np.float32, "anger": np.float32, "hung": np.float32, "exempt": np.float32, "status": np.int8,
          "wt": np.float32}
C_COLS = {"cprov": np.int8, "yield": np.float32, "price": np.float32, "disaster": np.float32,
          "mstock": np.float64, "inbound": np.float64, "msilver": np.float64}   # P2：县商粮存量、下旬到货（代表户单位，石）
# 省级（长度 3 或 3×36）：滚动一年应纳/实纳、民心基线、税率等
G_KEYS = ("due_hist", "paid_hist", "min_prev", "base_coef", "c0", "tax_rate", "stats", "turn", "version",
          "tun_stock", "pop_prev", "reg0", "out_acc")   # P2：宣大镇仓屯粮（实数石）、上次回写人口（万口）、开局税基（两）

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
    if int(S["g"].get("version", 1)) < VERSION: init_p2(S, w); S["g"]["version"] = np.array(VERSION)  # v1 存档补齐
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
    g["stats"] = np.zeros((3, 6))   # P2：各省 [粮价指数, 流民率, 兼并度, 从乱万口, 税基比, 宣大军粮缺(实数石)]
    g["turn"] = np.array(w["turn"]); g["version"] = np.array(VERSION)
    init_p2(S, w)
    w["abm"] = {"v": VERSION, "n": int(len(h["prov"])), "provs": list(PROVS3)}
    st = aggregate(S)
    w["soc"] = soc_summary(S, w, st, coef=g["base_coef"])
    return S

def init_p2(S, w):
    """P2 新状态的开局值（也用于把 v1 存档补齐）。"""
    h = S["h"]; c = S["c"]; g = S["g"]; nc = len(c["cprov"])
    if "mstock" not in c:
        need = np.bincount(h["county"], weights=h["kou"].astype(np.float64) * par("food_need") / XUN_PER_YEAR, minlength=nc)
        c["mstock"] = need * par("mstock0_xun")
    if "inbound" not in c: c["inbound"] = np.zeros(nc)
    if "msilver" not in c: c["msilver"] = c["mstock"] * c["price"].astype(np.float64)
    if "tun_stock" not in g: g["tun_stock"] = np.array(float(w["army"]["xuanda"]) * 1e4 * par("army_ration") / 2.0)
    if "reg0" not in g:
        g["reg0"] = np.bincount(h["prov"], weights=h["land_reg"].astype(np.float64) * h["wt"], minlength=3) * g["tax_rate"]
    if "out_acc" not in g: g["out_acc"] = np.zeros(3)   # 累计未回写的出省人口（万口）
    if "pop_prev" not in g:
        g["pop_prev"] = np.bincount(h["prov"], weights=h["kou"].astype(np.float64) * h["wt"] * (h["status"] != ST_TAO), minlength=3) / 1e4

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
        # P4：按累计田亩顺次配佃（随机次序），每个田主出佃≈其出租田，消除开局「超租」（原为按租田加权随机抽田主）
        tp = ten[rng.permutation(ten.size)]; rp = rt[rng.permutation(rt.size)]
        mid = np.cumsum(till[tp]) - till[tp] / 2.0
        k = np.minimum(np.searchsorted(np.cumsum(rent[rp]), mid), rp.size - 1)
        landlord[tp] = rp[k].astype(np.int32)
        asg = np.bincount(k, weights=till[tp], minlength=rp.size)          # 边界户溢出的部分按田主比例削去
        till[tp] *= np.minimum(1.0, np.divide(rent[rp], asg, out=np.ones(rp.size), where=asg > 0))[k]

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
    S["c"] = {k: np.asarray(ccols[k], dtype=dt) for k, dt in C_COLS.items() if k in ccols}

# ---------------- 每旬 ----------------
def step(S, w, notes):
    """跑一旬。由 sim.settle 在结算开头调用（本旬旨意已执行）。
    返回 {"coef":{省:完纳系数}, "dmin":{省:民心整数增量}, "dpop":{省:万口}, "rebel":[{"prov","kou"}], "why":[...]}。"""
    t0 = time.perf_counter()
    month, xun, yi = month_of(w["turn"])
    ctx = {"turn": w["turn"], "month": month, "xun": xun, "yi": yi, "rng": rng_for(w),
           "zai": [p in (w["flags"].get("zai") or {}) for p in PROVS3],
           "kaizhong": bool((w.get("abm") or {}).get("kaizhong"))}
    j7_cfg = w.get("j7")
    j7_on = isinstance(j7_cfg, dict) and j7_cfg.get("schemaVersion") == 1 and j7_cfg.get("enabled") is True
    if j7_on:
        ctx["_j7_pi"] = 1
        ctx["_j7_metrics"] = {
            "valid": True,
            "prov": "浙江",
            "turn": int(w["turn"]),
            "grain_in_shi": 0,
            "grain_direct_shi": 0,
            "grain_market_shi": 0,
            "grain_unalloc_shi": 0,
            "silver_in_liang": 0,
            "silver_hh_liang": 0,
            "silver_unalloc_liang": 0,
            "tax_relief_juan_bps": 0,
            "tax_relief_saved_liang": 0.0,
            "tax_arrear_saved_liang": 0.0,
            "tax_due_saved_liang": 0.0,
            "need_shi": 0.0,
            "unmet_shi": 0.0,
            "gap_bps": 0,
            "reconcile": {
                "direct_alloc": 0.0, "direct_actual": 0.0, "direct_diff": 0.0, "direct_bound": 0.0,
                "market_alloc": 0.0, "market_actual": 0.0, "market_diff": 0.0, "market_bound": 0.0,
                "silver_alloc": 0.0, "silver_actual": 0.0, "silver_diff": 0.0, "silver_bound": 0.0,
            },
        }
    absorb_ledger_shocks(S, w)
    ctx["kaizhong_pol"] = any(v.get("k") == "kaizhong" for v in ((w.get("abm") or {}).get("pol") or {}).values())
    policy_apply(S, w, ctx)      # P3：政令（加派/蠲免/清丈/开中/清勾/一条鞭）
    relief_inject(S, w, ctx)     # P3：赈灾粮银入县市场/饥户
    e02_return(S, w, ctx)        # P3：查案 E02 告成，庄田退佃户
    disband(S, w, ctx)
    apply_disaster(S, ctx)
    production(S, ctx)
    taxes(S, ctx)
    lending(S, ctx)
    land_shift(S, ctx)
    junxu(S, w, ctx)
    market(S, ctx)
    migrate(S, ctx)
    qinggou(S, ctx)              # P3：清勾逃军
    demography(S, ctx)
    revolt(S, ctx)
    update_anger(S, ctx)
    st = aggregate(S)
    g = S["g"]; h = S["h"]
    # 滚动一年实征率 → 完纳系数；再乘税基比（投献、抛荒使黄册税基缩水）
    due = g["due_hist"].sum(axis=1); paid = g["paid_hist"].sum(axis=1)
    rate = np.where(due > 0, paid / np.maximum(due, 1e-9), g["c0"])
    base = np.bincount(h["prov"], weights=h["land_reg"].astype(np.float64) * h["wt"] * (h["status"] == ST_ZAI), minlength=3) * g["tax_rate"]
    bratio = np.where(g["reg0"] > 0, base / np.maximum(g["reg0"], 1e-9), 1.0)
    pf = (1.0 + np.asarray(ctx.get("levy", np.zeros(3)))) * (1.0 - np.asarray(ctx.get("juan", np.zeros(3))))
    # P3：税基比与加派/蠲免乘在夹值之外（清丈、加派的增收不被 coef_hi 截掉）
    # P4：危机当旬折减（饥民、从乱），滚动一年实征率太迟钝
    luan_frac = st["luan"] / np.maximum(st["pop"], 1e-9)
    crisis = np.clip(1.0 - par("crisis_famine") * st["famine"] - par("crisis_luan") * luan_frac, par("crisis_floor"), 1.0)
    coef = np.clip(g["base_coef"] * rate / g["c0"], par("coef_lo"), par("coef_hi")) * bratio * pf * crisis
    # 民心增量（封顶，取整；余数留到下旬）
    cap = par("min_cap")
    d = np.clip(np.round(st["min_abm"] - g["min_prev"]), -cap, cap)
    g["min_prev"] = g["min_prev"] + d
    # 人口回写：出省者记入其余诸省（≥0.1 万口才写）
    dpop = {}
    for i, p in enumerate(PROVS3):
        dp = round(float(st["pop"][i] - g["pop_prev"][i]), 1)
        if abs(dp) >= 0.1: dpop[p] = dp; g["pop_prev"][i] += dp
    # 出三省者才记入其余诸省（生死不转移）；累计到 0.1 万口再写
    g["out_acc"] = g["out_acc"] + np.asarray(ctx.get("out_pop", np.zeros(3)))
    dout = round(float(g["out_acc"].sum()), 1)
    if dout >= 0.1: g["out_acc"] = g["out_acc"] * 0 + (float(g["out_acc"].sum()) - dout) / 3.0
    else: dout = 0.0
    rebel = {}
    for pi_, ci, k in ctx.get("revolt", []): rebel[PROVS3[pi_]] = rebel.get(PROVS3[pi_], 0.0) + k
    rebel = {p: k for p, k in rebel.items() if k >= par("rev_min_kou")}   # 太小的聚众不上账（下旬由 disband 散去）
    calm = [p for i, p in enumerate(PROVS3) if st["luan"][i] <= 0 and p not in rebel]   # ABM 从乱已散尽的省
    why = reasons(S, st, ctx)
    g["stats"] = np.array([[st["price"][i], st["liu"][i], st["jian"][i], st["luan"][i], bratio[i], float(ctx.get("army_short_real", 0.0)) if i == 2 else 0.0]
                           for i in range(3)])
    g["turn"] = np.array(w["turn"] + 1)
    w["soc"] = soc_summary(S, w, st, coef=coef, rate=rate, why=why)
    if os.environ.get("SOCSIM_PROFILE"):
        import sys; sys.stderr.write("socsim.step turn=%d %.1f ms\n" % (w["turn"], (time.perf_counter() - t0) * 1e3))
    ret = {"coef": {p: round(float(coef[i]), 4) for i, p in enumerate(PROVS3)},
           "dmin": {p: int(d[i]) for i, p in enumerate(PROVS3)},
           "dpop": dpop, "dout": dout,
           "dtc": round(-par("kz_salt"), 2) if ctx.get("kaizhong_pol") else 0.0,
           "darmy": {p: round(float(ctx["darmy"][i]), 2) for i, p in enumerate(PROVS3) if ctx.get("darmy") is not None and ctx["darmy"][i] >= 0.01},
           "rebel": [{"prov": p, "kou": round(k, 2)} for p, k in rebel.items()], "calm": calm, "why": why}
    if j7_on:
        pi = ctx["_j7_pi"]
        jm = ctx["_j7_metrics"]
        jm["anger_x10"] = int(round(float(st["anger"][pi]) * 10.0))
        jm["famine_bps"] = int(round(float(st["famine"][pi]) * 10000.0))
        ret["j7"] = jm
    return ret

def junxu(S, w, ctx):
    """宣大军需：先吃镇仓屯粮，不足按县户数摊成宣大各县市场上的军买（代表户单位）；军费账本已扣，不另扣银。"""
    g = S["g"]; h = S["h"]; c = S["c"]; XD = 2
    need = float(w["army"]["xuanda"]) * 1e4 * par("army_ration") / XUN_PER_YEAR
    stock = float(g["tun_stock"]); take = min(stock, need); stock -= take
    g["tun_stock"] = np.array(min(stock, need * XUN_PER_YEAR))     # 超过一年军需的屯粮解运/损耗
    rest = need - take
    nc = len(c["cprov"]); dem = np.zeros(nc)
    m = (h["prov"] == XD) & (h["status"] == ST_ZAI)
    if rest > 0 and m.any():
        wt = float(h["wt"][m][0]); cnt = np.bincount(h["county"][m], minlength=nc).astype(np.float64)
        dem = rest / wt * cnt / cnt.sum()
    ctx["army_dem"] = dem; ctx["army_need_real"] = rest

def demography(S, ctx):
    """生死（我加）：饱食在籍户偶添一口，饥饿户按饥饿指数减口；口数夹在 1–9。人口回写由此有涨有落。"""
    h = S["h"]; rng = ctx["rng"]; n = len(h["kou"])
    hung = h["hung"].astype(np.float64); live = (h["status"] == ST_ZAI) | (h["status"] == ST_LIU)
    born = live & (hung < 0.05) & (h["kou"] < 9) & (rng.random(n) < par("birth_p"))
    died = live & (h["kou"] > 1) & (rng.random(n) < par("death_hung") * hung)
    k = h["kou"].astype(np.int16) + born - died
    h["kou"] = np.clip(k, 1, 9).astype(H_COLS["kou"])
    ctx["died"] = np.bincount(h["prov"], weights=died * h["wt"].astype(np.float64), minlength=3)

def reasons(S, st, ctx):
    """本旬最多 3 条主因（给 GM 写奏报）。"""
    out = []; c = S["c"]; p0 = np.asarray(par("price0"))[c["cprov"]]
    r = c["price"] / p0; j = int(np.argmax(r))
    for pi_, ci, k in [r for r in ctx.get("revolt", []) if r[2] >= par("rev_min_kou")][:1]: out.append("%s第%d县民变约%.1f万口" % (PROVS3[pi_], ci, k))
    if r[j] >= 1.5: out.append("%s第%d县粮价%.1f倍" % (PROVS3[c["cprov"][j]], j, r[j]))
    for key, word in (("sold", "卖田"), ("touxian", "投献"), ("fled", "逃亡"), ("died", "饿死减口"), ("e02_n", "庄田退佃")):
        v = ctx.get(key)
        if v is not None and np.max(v) >= 100:
            i = int(np.argmax(v)); out.append("%s%s%d户" % (PROVS3[i], word, int(v[i])))
    if ctx.get("army_short_real", 0) > 1000: out.append("宣大军粮缺%.1f万石" % (ctx["army_short_real"] / 1e4))
    pol = []   # P3：旨意/政令落点（排在饥荒类主因之后）
    rl = ctx.get("relief")
    if rl is not None and np.max(rl) > 0: i = int(np.argmax(rl)); pol.append("%s赈济到县" % PROVS3[i])
    dm = ctx.get("darmy")
    if dm is not None and np.max(dm) >= 0.01: i = int(np.argmax(dm)); pol.append("%s清勾逃军%.2f万" % (PROVS3[i], dm[i]))
    qg = ctx.get("qz_gain")
    if qg is not None and np.max(qg) >= 1e4: i = int(np.argmax(qg)); pol.append("%s清丈增额%.1f万两" % (PROVS3[i], qg[i] / 1e4))
    tb = ctx.get("tb_new")
    if tb is not None and np.any(tb): pol.append("%s行一条鞭士绅哗然" % PROVS3[int(np.argmax(tb))])
    return (out[:2] + pol + out[2:])[:3]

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
    # P4：账本对三省人口的冲击（北虏入寇 −2 万等，上旬回写后发生）折成本省在籍户减口，免得账本人口与户籍脱节
    lp = (w.get("abm") or {}).get("lpop")
    if lp:
        rng = rng_for(w, "popshock")
        for i, p in enumerate(PROVS3):
            gap = float(lp[i]) - float(w["prov"][p]["pop"])
            m = np.flatnonzero((h["prov"] == i) & (h["status"] == ST_ZAI) & (h["kou"] > 1))
            if gap < 0.1 or m.size == 0: continue
            k = min(m.size, int(round(gap * 1e4 / float(h["wt"][m[0]]))))
            pick = m[rng.permutation(m.size)[:k]]
            h["kou"][pick] = h["kou"][pick] - 1
            g["pop_prev"][i] -= gap      # 已在账本上扣过，回写时不再重复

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
        gross = (h["till"].astype(np.float64) * (h["status"] == ST_ZAI) * c["yield"].astype(np.float64)[county]
                 * hs[prov] * (1.0 - c["disaster"].astype(np.float64)[county]))

    # ---- ② 种子、地租、屯粮：净产入本户 grain；佃租按 bincount 汇总到田主 ----
    net = gross * (1.0 - par("seed_cost"))
    m_dian = (kind == DIAN) & (h["landlord"] >= 0)
    rent = np.where(m_dian, gross * np.asarray(par("rent_rate"), dtype=np.float64)[prov], 0.0)
    net -= rent
    m_jun = kind == JUN
    tun = np.where(m_jun, gross * par("tun_rate"), 0.0)
    net -= tun                                                 # P2：屯粮入宣大镇仓（实数石）
    S["g"]["tun_stock"] = np.array(float(S["g"]["tun_stock"]) + float(np.dot(tun, wt)))
    add = np.maximum(net, 0.0)                                 # 净产不得为负
    if m_dian.any():
        add += np.bincount(h["landlord"][m_dian], weights=rent[m_dian], minlength=N)
    h["grain"] = (h["grain"].astype(np.float64) + add).astype(H_COLS["grain"])

    # ---- 副业（每旬，士绅/庄田主无）与商、吏固定收入 ----
    no_side = (kind == SHEN) | (kind == ZHUANG)
    stf = np.choose(np.clip(h["status"], 0, 3), [1.0, 0.0, 0.5, 0.0])        # P2：流民副业减半（乞讨佣工），逃户/从乱无
    side = np.where(no_side, 0.0, kou * par("side_income") / XUN_PER_YEAR) * stf   # 石
    silver_add = side * c["price"].astype(np.float64)[county]                 # 折银按县价
    act = h["status"] == ST_ZAI
    silver_add += np.where((kind == SHANG) & act, par("merchant_inc") / XUN_PER_YEAR, 0.0)
    silver_add += np.where((kind == LI) & act, par("xuli_inc") / XUN_PER_YEAR, 0.0)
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
    act = h["status"] == ST_ZAI                                   # P2：只有在籍户纳粮当差；离籍者旧欠留作坏账
    if share > 0.0:
        pf = (1.0 + np.asarray(ctx.get("levy", np.zeros(3)))) * (1.0 - np.asarray(ctx.get("juan", np.zeros(3))))   # P3：加派/蠲免
        due = (h["land_reg"].astype(np.float64)
               * g["tax_rate"].astype(np.float64)[prov] * share) * act * pf[prov]
        owed = due + arrear_old
        liq = silver + np.maximum(grain - keep, 0.0) * price
        want = (due * np.asarray(par("pay_prop"))[kind] + arrear_old * par("arrear_collect")) * act  # 豪强拖欠：只交一部分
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
    if ctx.get("_j7_metrics") is not None:
        jm = ctx["_j7_metrics"]
        jpi = ctx["_j7_pi"]
        juan_pi = float(np.asarray(ctx.get("juan", np.zeros(3)))[jpi])
        if share > 0.0 and juan_pi > 0.0:
            pm = prov == jpi
            levy_pi = float(np.asarray(ctx.get("levy", np.zeros(3)))[jpi])
            due_no_juan = (h["land_reg"].astype(np.float64)[pm] * g["tax_rate"].astype(np.float64)[jpi] * share) * act[pm] * (1.0 + levy_pi)
            due_saved = float(np.sum((due_no_juan - due[pm]) * wt[pm]))
            jm["tax_due_saved_liang"] = round(due_saved, 4)
        jm["tax_relief_saved_liang"] = round(jm["tax_arrear_saved_liang"] + jm["tax_due_saved_liang"], 4)

    # ---- 役：田赋之后，用剩余可动用财力；先银后粮；交不出不累计 ----
    ding = h["ding"].astype(np.float64)
    jia = h["jia"]
    junyao = ding * par("junyao_ding") / XUN_PER_YEAR
    cur_jia = (ctx["turn"] // XUN_PER_YEAR) % 10
    lijia = np.where(jia == cur_jia, par("lijia_duty") / XUN_PER_YEAR, 0.0)
    lijia = np.where(jia == -1, par("lizhang_duty") / XUN_PER_YEAR, lijia)
    corvee = (junyao + lijia) * (1.0 - h["exempt"].astype(np.float64))
    corvee = np.where((kind == ZHUANG) | (kind == JUN) | ~act, 0.0, corvee)
    tb = np.asarray(ctx.get("tiaobian", np.zeros(3, dtype=bool)))
    if tb.any():   # P3 一条鞭：本省役银总额不变，改按黄册田摊（士绅优免已在 policy_apply 减半）
        reg = np.where(act & (kind != ZHUANG) & (kind != JUN), h["land_reg"].astype(np.float64), 0.0)
        tot_c = np.bincount(prov, weights=corvee, minlength=3); tot_r = np.bincount(prov, weights=reg, minlength=3)
        per = np.divide(tot_c, tot_r, out=np.zeros(3), where=tot_r > 0)
        corvee = np.where(tb[prov], reg * per[prov], corvee)
    liq2 = silver + np.maximum(grain - keep, 0.0) * price
    corvee_pay = np.minimum(np.maximum(corvee, 0.0), liq2)
    silver, grain = _spend_silver_then_grain(silver, grain, keep, price, corvee_pay)
    h["_corvee_unpaid"] = (corvee - corvee_pay) > 0.001

    # ---- 写回（保持 H_COLS 的 dtype）----
    h["silver"] = silver.astype(H_COLS["silver"])
    h["grain"] = grain.astype(H_COLS["grain"])
    h["arrear"] = arrear.astype(H_COLS["arrear"])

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
    """⑨ 按省加权：平均不满、饥民率（在籍+流民，按口）、户均存粮、欠赋（万两）、人口（不含已离三省者）、
    粮价指数、流民率、兼并度（地主士绅庄田主占实田%）、从乱万口、ABM 民心。"""
    h = S["h"]; c = S["c"]; p = h["prov"]; wt = h["wt"].astype(np.float64); s_ = h["status"]
    kw = h["kou"].astype(np.float64) * wt
    live = (s_ == ST_ZAI) | (s_ == ST_LIU)
    kl = np.bincount(p, weights=kw * live, minlength=3); kl = np.maximum(kl, 1e-9)
    ang = np.bincount(p, weights=kw * live * h["anger"], minlength=3) / kl
    fam = np.bincount(p, weights=kw * live * (h["hung"] > par("famine_hung")), minlength=3) / kl
    hh = np.maximum(np.bincount(p, weights=wt * (s_ == ST_ZAI), minlength=3), 1e-9)
    grain = np.bincount(p, weights=h["grain"].astype(np.float64) * wt * (s_ == ST_ZAI), minlength=3) / hh
    arrear = np.bincount(p, weights=h["arrear"].astype(np.float64) * wt * (s_ == ST_ZAI), minlength=3) / 1e4
    pop = np.bincount(p, weights=kw * (s_ != ST_TAO), minlength=3) / 1e4
    liu = np.bincount(p, weights=kw * (s_ == ST_LIU), minlength=3) / np.maximum(pop * 1e4, 1e-9)
    luan = np.bincount(p, weights=kw * (s_ == ST_LUAN), minlength=3) / 1e4
    lr = h["land_real"].astype(np.float64) * wt
    big = (h["kind"] == DIZHU) | (h["kind"] == SHEN) | (h["kind"] == ZHUANG)
    jian = np.bincount(p, weights=lr * big, minlength=3) / np.maximum(np.bincount(p, weights=lr, minlength=3), 1e-9)
    p0 = np.asarray(par("price0"))[c["cprov"]]
    price = np.bincount(c["cprov"], weights=c["price"] / p0, minlength=3) / np.bincount(c["cprov"], minlength=3)
    return {"anger": ang, "famine": fam, "grain_hh": grain, "arrear": arrear, "pop": pop,
            "price": price, "liu": liu, "jian": jian, "luan": luan,
            "min_abm": 100.0 - ang - par("min_famine_k") * fam}

def soc_summary(S, w, st, coef, rate=None, why=None):
    """world.json 的 soc 键（≤300 字节）：各省 实征率/饥民%/平均不满/欠赋万两/粮价指数/流民%/兼并%/从乱万口，主因≤3。"""
    rate = rate if rate is not None else S["g"]["c0"]
    f = lambda v, k=1, d=1: [round(float(x) * k, d) for x in v]
    out = {"t": w["turn"], "征": f(rate, 1, 3), "饥": f(st["famine"], 100), "怨": f(st["anger"]), "欠": f(st["arrear"]),
           "价": f(st["price"], 1, 2), "流": f(st["liu"], 100), "兼": f(st["jian"], 100, 0), "乱": f(st["luan"])}
    import json
    while why and len(json.dumps(dict(out, 因=why), ensure_ascii=False, separators=(",", ":")).encode()) > 300: why = why[:-1]
    if why: out["因"] = why
    return out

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
    if ctx.get("_j7_metrics") is not None:
        jm = ctx["_j7_metrics"]
        jpi = ctx["_j7_pi"]
        m_zj = (h["prov"].astype(np.int64) == jpi) & active
        wt_zj = h["wt"].astype(np.float64)[m_zj]
        need_shi = float(np.sum(need[m_zj] * wt_zj))
        unmet_shi = float(np.sum(np.maximum(0.0, deficit[m_zj] - buy[m_zj]) * wt_zj))
        jm["need_shi"] = round(need_shi, 4)
        jm["unmet_shi"] = round(unmet_shi, 4)
        jm["gap_bps"] = int(round(10000.0 * unmet_shi / need_shi)) if need_shi > 0.0 else 0
        jm["valid"] = need_shi > 0.0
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

    want = np.where(lendable > 0.0, 0.0, want)   # 审稿修：有闲银可贷者不再借（否则商人可能借给自己、自还自债）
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
            debt[idx] = 0.0          # 审稿修：无主旧债（债主已失）作坏账，不转挂给新债主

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
        claim = np.bincount(cred, weights=surplus, minlength=N)   # 审稿修：同一债主多笔找价按比例付，不透支
        scale = np.divide(np.minimum(silver, claim), claim, out=np.zeros(N), where=claim > 0)
        pay = surplus * scale[cred]                       # creditor 实际付给卖方的余额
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


# ================= P2 · land_shift（Pi deepseek-flash 编写，我审改）=================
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


# ================= P2 · migrate（Pi deepseek-flash 编写，我审改）=================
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
    # 我改：逃户实田也随代赔归本里承接户并由其自种（原设计抛荒=0，十年内耕地单调缩水致饥荒螺旋）
    real = h["land_real"].astype(np.float64)
    tot_real = np.bincount(inv, weights=np.where(h["landlord"] < 0, real, 0.0) * fled, minlength=len(uli))
    add_real = tot_real[inv] * share
    h["land_real"] = (real + add_real).astype(H_COLS["land_real"])
    h["till"] = (h["till"].astype(np.float64) + add_real).astype(H_COLS["till"])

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


# ================= P2 · revolt（Pi deepseek-flash 编写，我审改）=================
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
    disp = ctx["rng"].random(len(st)) < float(par("rev_disperse"))   # 我加：从乱者每旬逃散/受抚
    for i, pname in enumerate(PROVS3):
        m = (h["prov"] == i) & (st == ST_LUAN)
        if not m.any(): continue
        if (pname + "民变") in rebel_t: m = m & disp
        if not m.any(): continue
        home_ok = (h["land_real"] > 0) | (h["landlord"] >= 0)      # 我改：有田或仍有田主的回籍复业，其余为流民
        st[m & home_ok] = ST_ZAI; st[m & ~home_ok] = ST_LIU
        a = h["anger"][m].astype(np.float64) - calm
        h["anger"][m] = np.clip(a, 0.0, 100.0).astype(H_COLS["anger"])
    h["status"] = st.astype(H_COLS["status"])


# ================= P3 政令/旨意落点（Pi 写，已审） =================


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
        # 摊到整个清丈期：每旬 +qz_anger×step，全程合计约 qz_anger×v（原写法每旬 +qz_anger，六旬即 +60，过猛）
        anger[raised] = np.clip(anger[raised] + float(par("qz_anger")) * step, 0.0, 100.0)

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
                    ar_pre = arrear[m_prov].copy() if (ctx.get("_j7_metrics") is not None and pi == ctx["_j7_pi"]) else None
                    arrear[m_prov] *= np.clip(1.0 - v, 0.0, 1.0)
                    if ar_pre is not None:
                        wt_p = h["wt"].astype(np.float64)[m_prov]
                        ar_saved = float(np.sum((ar_pre - arrear[m_prov]) * wt_p))
                        ctx["_j7_metrics"]["tax_arrear_saved_liang"] = round(
                            ctx["_j7_metrics"]["tax_arrear_saved_liang"] + ar_saved, 4
                        )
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
    if levy.any():   # P4：加派的民怨代价（此前只经逋欠催比间接体现，过轻）
        m = (status == ST_ZAI) & (levy[prov] > 0)
        an = h["anger"].astype(np.float64); an[m] = np.clip(an[m] + par("levy_anger") * levy[prov][m], 0.0, 100.0)
        h["anger"] = an.astype(H_COLS["anger"])
    ctx["juan"] = np.clip(juan, 0.0, 1.0)
    if ctx.get("_j7_metrics") is not None:
        jm = ctx["_j7_metrics"]
        jm["tax_relief_juan_bps"] = int(round(float(ctx["juan"][ctx["_j7_pi"]]) * 10000.0))
        jm["tax_relief_saved_liang"] = round(jm["tax_arrear_saved_liang"] + jm["tax_due_saved_liang"], 4)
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



def _qinggou_owner_capacity_ok(owner, amount, cap):
    """按给定顺序判断每户全额划田是否仍在该田主剩余 land_real 内（户主分组、组内保序）。"""
    m = owner.size
    if m == 0:
        return np.zeros(0, dtype=bool)
    # 按田主分组（stable → 组内保留随机顺序），算同组此前已请求的田亩数
    order = np.argsort(owner, kind="stable")
    own_s = owner[order]
    amt_s = amount[order]
    cap_s = cap[order]
    before_s = np.cumsum(amt_s) - amt_s
    start = np.r_[True, own_s[1:] != own_s[:-1]]
    start_pos = np.maximum.accumulate(np.where(start, np.arange(m), 0))
    group_before = before_s - before_s[start_pos]
    ok_s = (group_before + amt_s) <= cap_s + 1e-9
    ok = np.empty(m, dtype=bool)
    ok[order] = ok_s
    return ok


def qinggou(S, ctx):
    """T-b 清勾：流民军户按省概率勾回原籍县在籍、给屯田亩数；记 ctx["darmy"]（万丁）。"""
    h = S["h"]
    n = len(h["prov"])
    prov = h["prov"].astype(np.int64)
    status = h["status"]
    kind = h["kind"]
    wt = h["wt"].astype(np.float64)
    ding = h["ding"].astype(np.float64)

    qg = np.asarray(ctx.get("qinggou", np.zeros(3)), dtype=np.float64).reshape(-1)
    if qg.size < 3:
        qg = np.pad(qg, (0, 3 - qg.size))
    qg = np.clip(qg[:3], 0.0, 1.0)

    cand = (status == ST_LIU) & (kind == JUN) & (qg[prov] > 0.0)
    if not cand.any():   # 无清勾时不耗随机数，保持未行政令时的 P2 轨迹
        ctx["darmy"] = np.zeros(3); return
    sel = cand & (ctx["rng"].random(n) < qg[prov])
    darmy = np.zeros(3, dtype=np.float64)
    if sel.any():
        idx = np.flatnonzero(sel)
        darmy = np.bincount(prov[idx], weights=ding[idx] * wt[idx], minlength=3) / 1e4

        # 勾回前记下原里，供同里在籍户连坐加怨
        sel_li = np.unique(h["li"][idx])

        h["status"][idx] = ST_ZAI
        h["county"][idx] = h["home"][idx]
        h["till"][idx] = float(par("settle_till"))
        h["landlord"][idx] = -1

        anger = h["anger"].astype(np.float64)
        anger[idx] = np.clip(anger[idx] + float(par("qg_anger")), 0.0, 100.0)
        same_li = ((h["status"] == ST_ZAI) & (~sel)
                   & np.isin(h["li"], sel_li))
        anger[same_li] = np.clip(anger[same_li] + float(par("qg_anger_li")), 0.0, 100.0)
        h["anger"] = anger.astype(H_COLS["anger"])

        h["status"] = h["status"].astype(H_COLS["status"])
        h["county"] = h["county"].astype(H_COLS["county"])
        h["till"] = h["till"].astype(H_COLS["till"])
        h["landlord"] = h["landlord"].astype(H_COLS["landlord"])

    ctx["darmy"] = darmy


def e02_return(S, w, ctx):
    """T-b 查案 E02：北直隶庄田按比例退佃，佃户升自耕农；删 abm.e02，记 ctx["e02_n"]。"""
    h = S["h"]
    n = len(h["prov"])
    ctx["e02_n"] = np.zeros(3)
    abm = w.get("abm") or {}
    if not abm.get("e02"):
        return

    prov = h["prov"]
    kind = h["kind"]
    status = h["status"]
    landlord = h["landlord"].astype(np.int64)
    till = h["till"].astype(np.float64)
    land_real = h["land_real"].astype(np.float64)
    land_reg = h["land_reg"].astype(np.float64)

    zhuang = np.flatnonzero((prov == 0) & (kind == ZHUANG))
    budget = float(land_real[zhuang].sum() * float(par("e02_frac"))) if zhuang.size else 0.0
    if budget > 0.0:
        owner_is_zhuang = np.zeros(n, dtype=bool)
        owner_is_zhuang[zhuang] = True
        valid_owner = (landlord >= 0) & (landlord < n)
        safe_owner = np.where(valid_owner, landlord, 0)
        cand = np.flatnonzero((status == ST_ZAI) & valid_owner
                              & owner_is_zhuang[safe_owner] & (till > 0.0))
        if cand.size:
            order = cand[ctx["rng"].permutation(cand.size)]
            own = landlord[order]
            amount = till[order]
            cap = land_real[own]
            fits_owner = _qinggou_owner_capacity_ok(own, amount, cap)

            # 随机序上按预算取整户；遇到田主容量不足的户跳过，预算不足则后面不再取
            asked = np.where(fits_owner, amount, 0.0)
            within_budget = np.cumsum(asked) <= budget + 1e-9
            take = fits_owner & within_budget
            chosen = order[take]

            if chosen.size:
                sel_amount = till[chosen]
                reduce = np.bincount(landlord[chosen], weights=sel_amount, minlength=n)
                land_real = np.maximum(land_real - reduce, 0.0)
                land_real[chosen] = sel_amount
                land_reg[chosen] = sel_amount

                h["kind"][chosen] = ZG
                h["landlord"][chosen] = -1
                h["land_real"] = land_real.astype(H_COLS["land_real"])
                h["land_reg"] = land_reg.astype(H_COLS["land_reg"])
                h["exempt"][chosen] = 0.0
                anger = h["anger"].astype(np.float64)
                anger[chosen] = np.clip(anger[chosen] - 15.0, 0.0, 100.0)
                h["anger"] = anger.astype(H_COLS["anger"])
                h["kind"] = h["kind"].astype(H_COLS["kind"])
                h["landlord"] = h["landlord"].astype(H_COLS["landlord"])
                h["exempt"] = h["exempt"].astype(H_COLS["exempt"])

                ctx["e02_n"] = np.array([float(h["wt"][chosen].astype(np.float64).sum()), 0.0, 0.0])

    del w["abm"]["e02"]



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
        jm = ctx.get("_j7_metrics") if (ctx.get("_j7_metrics") is not None and pi == ctx.get("_j7_pi")) else None
        grain_in_shi = int(round(grain)) if jm is not None else 0
        silver_in_liang = int(round(silver)) if jm is not None else 0
        gd_float = 0.0
        gd_int = 0
        gm_int = 0
        gu_int = 0
        actual_direct = 0.0
        direct_bound = 0.0
        market_alloc = 0.0
        actual_market = 0.0
        market_bound = 0.0
        silver_alloc = 0.0
        sv_int = 0
        su_int = 0
        actual_silver = 0.0
        silver_bound = 0.0

        # ---- P4：粮先按口直放饥户（放赈/施粥，比例 relief_direct），余粮再入县市场平粜 ----
        if grain > 0.0:
            fed = np.flatnonzero(pm & live & (hung > 0.05))
            if fed.size:
                gd = grain * par("relief_direct"); kf = h["kou"][fed].astype(np.float64)
                gr = h["grain"].astype(np.float64)
                h_g_pre = gr[fed].copy() if jm is not None else None
                gr[fed] += gd / wt * kf / kf.sum()
                h["grain"] = gr.astype(H_COLS["grain"]); grain -= gd
                if jm is not None:
                    gd_float = gd
                    gd_int = min(grain_in_shi, int(round(gd)))
                    h_g_post = h["grain"][fed].astype(np.float64)
                    actual_direct = float(np.sum((h_g_post - h_g_pre) * wt))
                    direct_bound = float(np.sum(0.5 * np.spacing(h["grain"][fed].astype(np.float32)).astype(np.float64) * wt)) + 1e-6 * max(1.0, gd_float)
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
                c_m_pre = c["mstock"][pcm].astype(np.float64).copy() if jm is not None else None
                c["mstock"] = (c["mstock"].astype(np.float64) + add).astype(C_COLS["mstock"])
                if jm is not None:
                    market_alloc = grain
                    gm_int = grain_in_shi - gd_int
                    c_m_post = c["mstock"][pcm].astype(np.float64)
                    actual_market = float(np.sum((c_m_post - c_m_pre) * wt))
                    market_bound = float(np.sum(0.5 * np.spacing(c["mstock"][pcm].astype(np.float32)).astype(np.float64) * wt)) + 1e-6 * max(1.0, grain)
            elif jm is not None:
                gu_int = grain_in_shi - gd_int
        elif jm is not None and grain_in_shi > gd_int:
            gu_int = grain_in_shi - gd_int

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
                h_s_pre = sv[idx].copy() if jm is not None else None
                sv[idx] += silver / wt / idx.size
                h["silver"] = np.maximum(sv, 0.0).astype(H_COLS["silver"])
                if jm is not None:
                    silver_alloc = silver
                    sv_int = silver_in_liang
                    h_s_post = h["silver"][idx].astype(np.float64)
                    actual_silver = float(np.sum((h_s_post - h_s_pre) * wt))
                    silver_bound = float(np.sum(0.5 * np.spacing(h["silver"][idx].astype(np.float32)).astype(np.float64) * wt)) + 1e-6 * max(1.0, silver)
            elif jm is not None:
                su_int = silver_in_liang

        if jm is not None:
            jm["grain_in_shi"] += grain_in_shi
            jm["grain_direct_shi"] += gd_int
            jm["grain_market_shi"] += gm_int
            jm["grain_unalloc_shi"] += gu_int
            jm["silver_in_liang"] += silver_in_liang
            jm["silver_hh_liang"] += sv_int
            jm["silver_unalloc_liang"] += su_int
            rec = jm["reconcile"]
            rec["direct_alloc"] += gd_float
            rec["direct_actual"] += actual_direct
            rec["direct_diff"] = rec["direct_actual"] - rec["direct_alloc"]
            rec["direct_bound"] += direct_bound
            rec["market_alloc"] += market_alloc
            rec["market_actual"] += actual_market
            rec["market_diff"] = rec["market_actual"] - rec["market_alloc"]
            rec["market_bound"] += market_bound
            rec["silver_alloc"] += silver_alloc
            rec["silver_actual"] += actual_silver
            rec["silver_diff"] = rec["silver_actual"] - rec["silver_alloc"]
            rec["silver_bound"] += silver_bound

        relief[pi] += max(0.0, float(q.get("g", 0.0))) + silver

    del w["abm"]["inj"]
    ctx["relief"] = relief

