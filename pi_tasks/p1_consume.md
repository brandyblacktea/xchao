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
