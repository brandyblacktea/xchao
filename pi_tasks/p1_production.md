任务：实现 socsim.py 的 `production(S, ctx)`。
规则：
- hs = harvest_share(S, ctx["month"])（长度 3，按省）；毛产 gross = till × S["c"]["yield"][county] × hs[prov] × (1 − S["c"]["disaster"][county])（石）。非收获旬 gross 全 0，可直接跳过收获部分。
- 种子：净 = gross × (1 − par("seed_cost"))。
- 佃户（kind==DIAN 且 landlord≥0）：地租 = gross × par("rent_rate")，从其净产中扣，用 np.bincount(landlord, weights=地租, minlength=N) 加到田主 grain。
- 军户（kind==JUN）：屯粮 = gross × par("tun_rate")，从净产中扣（出模型）。
- 其余净产加到本户 grain（净产不得为负，取 max 0）。
- 每旬（不论是否收获）：副业 kou × par("side_income")/36 石，按县价 S["c"]["price"][county] 折银加到 silver，士绅、庄田主没有；商人另 + par("merchant_inc")/36 两；胥吏另 + par("xuli_inc")/36 两。
- 在 S["g"]["stats"] 不要写；在 ctx 里记 ctx["prod"] = 各省本旬毛产（万石，乘 wt/1e4，长度 3 的 np 数组）供调试。
自测（不写文件）：构造 w=json.load(open('ref/live_world.json'))，S=socsim.init(w)（若 init_households 还没实现就跳过自测并说明），对 turn 12（五月上旬）构造 ctx（参照 step()），调 production，打印各省毛产万石与各类户 grain 均值变化；全年三省毛产合计大致应 > 口粮需求（口×2.6）。
完成后简短回复要点和自测数字。
