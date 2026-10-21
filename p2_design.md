# P2 设计（机制层）· 函数契约

约定沿用 P1：户级存量按「一户」记；同省各户 wt 相同，所以县内/省内按代表户直接求和即可，跨省或与账本换算时才乘 wt。新参数全标「游戏假设」。
status：0 在籍｜1 逃户（已离三省，退出一切计算）｜2 流民（在三省内游荡）｜3 从乱（入了民变，不种不纳不吃市场粮）。
新状态：C["mstock"] 县市场商粮存量（代表户单位，石）；C["inbound"] 已发出、下旬到货；G["tun_stock"] 宣大镇仓屯粮（实数石）；G["pop_prev"]（3，万口，上次回写人口）；G["reg0"]（3，开局黄册税基 Σland_reg×tax_rate×wt，两）。

## 每旬顺序（step）
absorb_ledger_shocks → disband（账本已无「某省民变」则本省从乱户散为流民）→ apply_disaster → production → taxes → lending → land_shift → junxu → market → migrate → revolt → update_anger → aggregate。

## T1 market(S, ctx)（取代 P1 consume；去掉 P1 的外卖出口汇）
输入：ctx["army_dem"]（长度=县数，代表户单位石；无则 0），ctx["kaizhong"]（bool）。
1. 到货：mstock += inbound；inbound = 0。
2. 先吃自家粮：need = kou×food_need/36（status 1/3 need=0）；eat=min(grain,need)；deficit。
3. 余粮出售：reserve = 到下次收获口粮；offer = sell_rate × max(grain−reserve,0)；粮−、银+ offer×price；mstock += offer。
4. 缺粮户买：dem = min(deficit, silver / (price×(1+margin)))；县总需 Dt = Σdem + army_dem；fill = min(1, mstock/Dt)；买到 buy=dem×fill 即吃，银− buy×price×(1+margin)；军买 army_dem×fill；mstock −= Dt×fill。记 ctx["army_short"]（宣大军需未满足，代表户石）。
5. 调价：avail = 第 4 步前 mstock；pressure = (Dt − k_turn×avail)/(Dt + k_turn×avail + ε) ∈[−1,1]；price ×= 1 + price_step×pressure；再 ×(price0/price)^price_revert；夹在 price_band×price0 内。（每旬变动 ≤ price_step≈±20%）
6. 城市/外地需求：out = mstock × city_rate × min(2, price0/price)；mstock −= out；本县商人户均分银 out×price（无商人则散失）。
7. 县际调运（晚一期到、有上限）：每县找本省粮价最高县 j（北直隶各县另可选宣大最高价县）；cost = ship_cost_in（省内）或 ship_cost_bx（北直隶→宣大；开中时 ship_cost_kz，上限×2）；gap = p_j − p_i×(1+cost)>0 时 q = ship_cap × mstock_i × min(1, gap/p_i)；mstock_i −= q；inbound_j += q × wt_i/wt_j（跨省换算代表户单位）。
8. 损耗：grain、mstock × (1−grain_rot)。
9. unmet=(deficit−buy)/need、hung 同 P1；留 _unmet。

## T2 lending(S, ctx)（在 market 前：借银买粮）
1. 计息：debt ×= 1+debt_rate。
2. 还债：cash_need = price×max(0, 到下次收获口粮 − grain)；repay = min(debt, repay_rate×max(silver−cash_need,0))；银交给 creditor（bincount）；debt<0.01 则清零、creditor=−1。
3. 借：借方 = status0 且 kind∈{自耕农,佃户,军户,胥吏,商人}；want = max(0, 本旬缺口×price×(1+margin) − silver)，征期再加 arrear×0.5；额度 credit = land_real×land_price×loan_ltv + kou×credit_kou，want ≤ max(0, credit−debt)。贷方 = status0 且 kind∈{地主,士绅,庄田主,商人}，lendable = lend_share×max(0, silver−lend_keep[kind])。每县：fill=min(1, L/D)；借方得 want×fill；各贷方按 lendable 比例出银（不超过其所有）。无债主的借方按 lendable 加权随机定 creditor；已有债主的不变。
4. 卖田抵债（兼并）：land_price(县) = land_price_years × yield × price（两/亩）。自耕农 debt > sale_ratio × land_real×land_price 且 creditor≥0：全部 land_real、land_reg 过给 creditor；debt −= 田价，余款给卖方银、债清；卖方 kind→佃户、landlord=creditor、till 不变（原田佃种）。ctx["sold"]= 每省卖田户数×wt。

## T3 land_shift(S, ctx)
- 诡寄：status0 的自耕农/地主，land_reg>0，每旬概率 p_guiji×(1+guiji_arrear_k×[arrear>0])，把 guiji_frac 的 land_reg 挂到本县随机一户士绅名下（land_real 不动）；付士绅一次 guiji_fee×挪走的年税额（两）。本县无士绅则不发生。
- 投献：status0 自耕农，条件 debt > 0.2×田价 或 anger>touxian_anger，每旬概率 p_touxian：land_real 全部交本省随机一户庄田主（先本县、无则本省），land_reg 归 0（入另册）；本户 → 佃户、landlord=该庄田主、till 不变、exempt=1（庄户免役）、anger −10。
- ctx["guiji"], ctx["touxian"]：每省发生户数×wt。

## T4 migrate(S, ctx)
- 逃亡：status0 且 kind∈{自耕农,佃户,军户}：p = flee_base + flee_hung×max(0,hung−0.1) + flee_anger×max(0,anger−70)/30 + flee_debt×[debt>credit]（credit 同 T2）。
- 逃户代赔：逃者 arrear 与 land_reg 按本里（同 li）其余 status0 户的 land_reg+0.1 比例摊入（本里无人则留在逃者身上作坏账）；逃者 land_real 抛荒（=0）、till=0、landlord=−1；status→2。
- 流民移动：每旬 move_p 概率移到本省粮价最低县（county 改，home 不动）。
- 流民落籍：本县 hung 均值<settle_hung 时每旬 settle_p 概率 → status0、kind=佃户、landlord=本县随机出租户（地主/士绅/庄田主，按 land_real 加权）、till=settle_till、li=该田主之 li、jia 随机 0–9、anger −10。无出租户则不落籍。
- 出省：每旬 leave_p 概率 → status1；ctx["out_pop"]（3，万口）=Σkou×wt/1e4。

## T5 revolt(S, ctx)
- 县级：liu = 流民口/（在籍+流民口）；ang = 在籍+流民按口平均不满；liu>rev_liu 且 ang>rev_anger 时按 rev_p 起事：本县 status∈{0,2} 且 anger>rev_join 的户 → status3。
- ctx["revolt"] = [(省号, 县号, 万口)]；同省多县合并上报。
- disband(S, w)：某省有 status3 户但账本 active 里没有 t=="某省民变" 且 k=="rebel" 的事项（被平定）→ 这些户 status→2、anger −rev_calm。

## junxu(S, ctx)（我写）
屯粮（production 里军户 gross×tun_rate）入 G["tun_stock"]（×wt）；宣大军需 = 宣大兵(万)×1e4×army_ration/36；先吃 tun_stock，不足部分按县户数分到宣大各县 ctx["army_dem"]（÷wt 成代表户单位）；军费已在账本扣，不另扣。tun_stock 超过一年军需的部分归 0（解运/损耗）。开中 = w["abm"].get("kaizhong")，P2 只读开关（P3 政令去设）。

## 回写（我写）
- coef = clip(base_coef × rate/c0 × base_ratio)，base_ratio = 当前 Σland_reg×tax_rate×wt / reg0（诡寄不改 base，投献与抛荒使其下降；代赔使其回升）。
- 人口：三省 pop = Σkou×wt（status≠1）/1e4；与 pop_prev 之差 ≥0.1 万口时回写 pop:省 与 pop:其余诸省（出省者流入其余诸省）。
- 民变：ctx["revolt"] 每省 → 账本已有「某省民变」则势+5，否则 new_ev(t=某省民变, who=兵部, k=rebel, s=20+min(30,万口×10), src=ABM)。账本原「民心<30」骰不动，同名自然变成加势。
- soc 增「价」（省均粮价/price0）、「流」（流民率%）、「兼」（地主士绅庄田主占实田%）、「乱」（从乱万口）、「因」≤3 条主因。≤300 字节。

## 新参数（全部游戏假设）
price_step 0.20｜price_revert 0.05｜price_band (0.4,4.0)｜k_turn 0.3｜sell_rate 0.3｜margin 0.05｜city_rate 0.02｜ship_cost_in 0.15｜ship_cost_bx 0.35｜ship_cost_kz 0.08｜ship_cap 0.2｜mstock0_xun 3（开局县商粮=几旬县口粮）
debt_rate 0.01/旬（≈月息三分）｜repay_rate 0.5｜loan_ltv 0.6｜credit_kou 0.5 两/口｜lend_share 0.5｜lend_keep (地主20,士绅50,庄田主100,商人20)｜land_price_years 2.0｜sale_ratio 0.3
p_guiji 0.002｜guiji_arrear_k 4｜guiji_frac 0.5｜guiji_fee 0.1｜p_touxian 0.003｜touxian_anger 75
flee_base 0.0003｜flee_hung 0.05｜flee_anger 0.01｜flee_debt 0.005｜move_p 0.5｜settle_hung 0.1｜settle_p 0.03｜settle_till 5｜leave_p 0.02
rev_liu 0.05｜rev_anger 65｜rev_p 0.2｜rev_join 75｜rev_calm 25｜army_ration 6.0 石/兵/年（含马料）

## 审稿修订（deepseek-v4-pro 审稿后定稿，以此为准）
R1 市场银：每县一个商号银池 C["msilver"]（代表户单位两，开局=mstock×price）。卖方收银由 msilver 付（offer 受 msilver/price 限制）；买方付银（含 margin）进 msilver；城市外需 out×price 进 msilver（外地流入，故意的汇）；县际调运不动银（同一商号体系内部）。msilver 超过 2×mstock×price 的部分作利润均分给本县 status0 商人户（无商人则留池）。
R2 落籍不造田：出租户可租余量 free = land_real − 自种 till − Σ其佃户 till（bincount landlord）；落籍 till=min(settle_till, free)，free<1 亩的田主不选；按 free 加权选田主。
R3 除零：一切 a/b 用 np.divide(where=b>0)；Dt=0 时 fill=1；lending D=0 时不借。
R4 价格：price_step 仍 0.20（用户定），price_revert 改 0.15，price_band 改 (0.5, 3.0)；田价改用 price0：land_price = land_price_years × yield × price0（不随市价螺旋）。
R5 卖田：debt > sale_ratio×田价 时全卖；田价先抵债（debt −= min(debt, 田价)），田价超出债的部分由 creditor 付给卖方 min(creditor 银, 余额)，付不出的部分算贱卖损失；债未清完的余债仍挂着。只在 creditor≥0 且 creditor 为在籍时发生。
R6 status：production/taxes 已加 status==0 掩码（我已改）；从乱户 need=0（就食于外，不入市场）；逃者摊出后 land_reg=0、arrear=0。
R7 逃户欠赋：本里无在籍户可摊时当场核销（arrear=0），不留在流民身上；aggregate 欠赋只算在籍户。
R8 lending 自算缺口：deficit = max(0, kou×food_need/36 − grain)（税后口径），不得读 _unmet。
