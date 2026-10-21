通用规则：只改 /workspace/xchao-sim-dev/socsim.py 中指定的函数（替换 `raise NotImplementedError`；可在它上方加私有辅助函数 _xxx），不改其它函数和其它文件，不运行 git、不运行 sim.py、不写 world.json。全部向量化 numpy（按户不要 Python 循环）。同省 wt 相同、县只属一省，所以县内户与户之间转移可按「一户」直接算，不必乘 wt；跨省汇总（写 g 数组）才乘 wt。金额单位：户级 两/石；S["g"] 的 due_hist/paid_hist 单位为「两」（与 init() 预填一致）。参数一律用 par("名")，省别参数按 h["prov"] 索引（np.array(par(...))[h["prov"]]），县别量按 h["county"] 索引 S["c"]。dtype 保持 H_COLS 原样（写回前 astype）。先读 socsim.py 全文和 pi_tasks/p0_brief.md 第 5 节。
任务：实现 socsim.py 的 `consume(S, ctx)`。
规则：
- need = kou × par("food_need")/36（石/旬）。先吃自家粮：eat = min(grain, need)，grain −= eat，deficit = need − eat。
- 余粮户：reserve = kou × par("food_need")/12 × months_to_harvest(ctx["month"])；surplus = max(0, grain − reserve)。
- 缺粮户可买量：dem = min(deficit, silver / price[county])。
- 按县清算（price 固定，P1 不动价）：D = 县内 Σdem，Sup = 县内 Σsurplus（np.bincount(county, …, minlength=县数)）；traded = min(D, Sup)；买方得 dem × traded/D，卖方卖 surplus × traded/Sup（D 或 Sup 为 0 时该县不成交）；买方 silver −= 买量×price、grain 不变（买来即吃），卖方 grain −= 卖量、silver += 卖量×price。
- 未满足 unmet = (deficit − 买量)/need，裁到 [0,1]；h["_unmet"] = unmet；h["hung"] = (1−α)·hung + α·unmet，α = par("hung_alpha")。
- 检查守恒：县内买卖粮、银各自总量守恒（可在自测里 assert）。
自测（不写文件）：S=socsim.init(json.load(open('ref/live_world.json')))，对 turn 3、turn 24 构造 ctx 调 consume，打印各省饥民率（hung>0.2 的口比例）、成交量；assert 银、粮守恒（误差<1e-3 相对）。
完成后简短回复要点和自测数字。
