# -*- coding: utf-8 -*-
"""商号投资平衡原型（只读诊断，不是引擎，不被任何代码引用）。

用途：给站主审阅“商号投资平衡表”提供固定种子的 10 年模拟结果。
年度粒度（1 年 = 36 旬 = 一次年结）。参数全部集中在 SECTORS 与 SHOCKS，改数后重跑即可。
用法：python3 tools/proto/cos_balance_sim.py [--runs 2000] [--years 10] [--seed 20261108]
"""
import argparse, random, statistics as st

# 行业：mu 平年利润率；sigma 个体波动；payout 分红比例（占利润）；land 归属省（叙事用）
SECTORS = {
    "粮行":   dict(mu=0.072, sigma=0.030, payout=0.85),
    "货栈码头": dict(mu=0.088, sigma=0.035, payout=0.85),
    "布庄丝绸": dict(mu=0.100, sigma=0.050, payout=0.80),
    "盐业":   dict(mu=0.106, sigma=0.060, payout=0.80),
    "钱庄":   dict(mu=0.114, sigma=0.060, payout=0.80),
    "铁冶矿山": dict(mu=0.118, sigma=0.075, payout=0.75),
    "海商":   dict(mu=0.168, sigma=0.095, payout=0.75),
}
# 世界事件：每年发生概率 与 对各行业利润率的冲击（可正可负）
SHOCKS = {
    "灾荒":   dict(p=0.20, eff={"粮行": +0.030, "货栈码头": -0.030, "布庄丝绸": -0.035, "钱庄": -0.020, "盐业": -0.010}),
    "倭患":   dict(p=0.12, eff={"海商": -0.120, "布庄丝绸": -0.030, "货栈码头": -0.015}),
    "海禁":   dict(p=0.10, eff={"海商": -0.140, "布庄丝绸": -0.020}),
    "北虏扰边": dict(p=0.15, eff={"盐业": -0.070, "货栈码头": -0.015, "铁冶矿山": +0.040}),
    "重税":   dict(p=0.15, eff={"钱庄": -0.030, "布庄丝绸": -0.030, "盐业": -0.020, "铁冶矿山": -0.020, "海商": -0.020}),
    "民心低迷": dict(p=0.20, eff={k: -0.015 for k in SECTORS}),
}
# 个体危机（掌柜卷款、失火、被查抄、挤兑等）：每年概率；发生时当年利润冲击 -0.25，并有 CRISIS_DEAD 概率直接倒闭
CRISIS_P = {"粮行": 0.010, "货栈码头": 0.013, "布庄丝绸": 0.020, "盐业": 0.025, "钱庄": 0.030, "铁冶矿山": 0.035, "海商": 0.055}
CRISIS_HIT = -0.25
CRISIS_DEAD = 0.40
LOSS_AMP = 1.5        # 亏损年估值缩水放大系数
BANKRUPT_VAL = 0.30   # 估值跌破初值该比例进入倒闭风险
BANKRUPT_P = 0.50     # 触发后每年倒闭概率
BANKRUPT_LOSS_RUN = 2 # 连续亏损年数超过此值倒闭
BANKRUPT_LOSS_THR = -0.06
RECOVER = (0.15, 0.35)  # 倒闭清算回收 = 当时估值 × 区间
SELL = (0.85, 1.10)     # 到期出售成交 = 估值 × 区间

def one(sector, years, rng):
    s = SECTORS[sector]; val = 1.0; divs = []; loss_run = 0; dead = False; recover = 0.0
    for y in range(years):
        prof = rng.gauss(s["mu"], s["sigma"]); crisis = rng.random() < CRISIS_P[sector]
        if crisis: prof += CRISIS_HIT
        for sh in SHOCKS.values():
            if rng.random() < sh["p"]: prof += sh["eff"].get(sector, 0.0)
        if prof >= 0:
            d = val * prof * s["payout"]; val *= 1 + prof * (1 - s["payout"]); loss_run = 0
        else:
            d = 0.0; val *= 1 + prof * LOSS_AMP; loss_run = loss_run + 1 if prof < BANKRUPT_LOSS_THR else 0
        divs.append(d)
        if (crisis and rng.random() < CRISIS_DEAD) or loss_run > BANKRUPT_LOSS_RUN or (val < BANKRUPT_VAL and rng.random() < BANKRUPT_P):
            dead = True; recover = val * rng.uniform(*RECOVER); break
    divs += [0.0] * (years - len(divs))
    exit_v = recover if dead else val * rng.uniform(*SELL)
    return dict(dead=dead, divs=divs, exit=exit_v, total=sum(divs) + exit_v)

def pct(xs, q):
    xs = sorted(xs); return xs[min(len(xs) - 1, int(q * len(xs)))]

def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--runs", type=int, default=2000)
    ap.add_argument("--years", type=int, default=10); ap.add_argument("--seed", type=int, default=20261108)
    a = ap.parse_args()
    print("行业 | 平年分红率(无事件) | 年均实得分红率 | 10年总回报倍数 均值 | P10/P50/P90 | 年化(P50) | 十年内倒闭率 | 到期出售(存活)均值 | 倒闭清算均值")
    tot_div = []
    for sec in SECTORS:
        rng = random.Random("%s|%s" % (a.seed, sec)); rs = [one(sec, a.years, rng) for _ in range(a.runs)]
        tot = [r["total"] for r in rs]; dead = sum(r["dead"] for r in rs) / a.runs
        ann = (pct(tot, 0.5)) ** (1.0 / a.years) - 1
        yd = st.mean(sum(r["divs"]) / a.years for r in rs)
        alive = [r["exit"] for r in rs if not r["dead"]]; dd = [r["exit"] for r in rs if r["dead"]]
        flat = SECTORS[sec]["mu"] * SECTORS[sec]["payout"]
        print("%s | %.1f%% | %.1f%% | %.2f | %.2f / %.2f / %.2f | %.1f%% | %.1f%% | %.2f | %s" % (
            sec, flat * 100, yd * 100, st.mean(tot), pct(tot, .1), pct(tot, .5), pct(tot, .9), ann * 100, dead * 100,
            st.mean(alive) if alive else 0, ("%.2f" % st.mean(dd)) if dd else "—"))
        tot_div.append(yd)
    print("全行业年均实得分红率均值：%.1f%%（锚：置产 yield 8%%、招租上限 15%%）" % (st.mean(tot_div) * 100))

if __name__ == "__main__":
    main()
