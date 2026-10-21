通用规则：只改 /workspace/xchao-sim-dev/socsim.py 中指定的函数（替换 `raise NotImplementedError`；可在它上方加私有辅助函数 _xxx），不改其它函数和其它文件，不运行 git、不运行 sim.py、不写 world.json。全部向量化 numpy（按户不要 Python 循环）。同省 wt 相同、县只属一省，所以县内户与户之间转移可按「一户」直接算，不必乘 wt；跨省汇总（写 g 数组）才乘 wt。金额单位：户级 两/石；S["g"] 的 due_hist/paid_hist 单位为「两」（与 init() 预填一致）。参数一律用 par("名")，省别参数按 h["prov"] 索引（np.array(par(...))[h["prov"]]），县别量按 h["county"] 索引 S["c"]。dtype 保持 H_COLS 原样（写回前 astype）。先读 socsim.py 全文和 pi_tasks/p0_brief.md 第 5 节。
任务：实现 socsim.py 的 `taxes(S, ctx)`。先在 PARAM 表末尾（"zai_cut" 之后）加一项 `"lizhang_duty": (0.5, 0.0, 5.0, "两/户/年 里长户每年均摊的里甲役折银", True),`——这是唯一允许改的非函数处。
规则（按户向量化）：
- share = tax_share(ctx["month"])；本旬田赋应纳 due = land_reg × S["g"]["tax_rate"][prov] × share（两）。owed = due + arrear。
- 留粮 keep = par("keep_food") × kou × par("food_need")/12 × months_to_harvest(ctx["month"])（石）；可动用 liq = silver + max(0, grain − keep) × price[county]。
- 浮收率 f = par("fushou")：实纳 pay = min(owed, liq/(1+f))；户共付出 pay×(1+f)：先扣银，银不够再按县价卖粮（grain −= 缺额/price）。浮收部分 pay×f 按县汇总（np.bincount(county, weights=…)），平均分给本县胥吏户（kind==LI）的 silver；县内无胥吏则作损耗丢弃。
- arrear = owed − pay（≥0）。
- 记账：S["g"]["due_hist"][:, ctx["yi"]] = 各省 Σ due×wt；S["g"]["paid_hist"][:, ctx["yi"]] = 各省 Σ pay×wt（两）。注意 due_hist/paid_hist 是 float64 (3,36)。
- 临时列：h["_arrear_flag"] = (share>0) & (arrear>0.01)。
- 役（田赋之后，用剩余的可动用财力，同样先银后卖粮）：均徭 = ding × par("junyao_ding")/36；里甲 = 当年当甲户（jia == (ctx["turn"]//36) % 10）par("lijia_duty")/36，里长户（jia == −1）par("lizhang_duty")/36；合计 × (1 − exempt)。庄田主、军户不派民役。交不出的部分不累计，只记临时列 h["_corvee_unpaid"] = 未交 > 0.001。役银出模型。
- 非征期（share==0）仍要派役、仍要把 due_hist/paid_hist[:, yi] 写成本旬实际值（旧欠也可在非征期追缴？——不追：非征期 owed 只算 0，arrear 保留不动，pay=0）。
自测（不写文件）：S=socsim.init(json.load(open('ref/live_world.json')))（init_households 若未实现则跳过并说明），对 turn 18（七月上旬）构造 ctx 调 taxes，打印各省本旬 Σdue×wt、Σpay×wt（万两）、欠户比例；对 turn 30（十一月上旬）再调一次。
完成后简短回复要点和自测数字。
