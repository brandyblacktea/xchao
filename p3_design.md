# P3 设计 · 政令与旨意落点（函数契约）

政令只在 ABM 开启时可用；存 w["abm"]["pol"] = {"加派:北直隶": {"k":"levy","p":"北直隶","v":0.1,"t":9,"n":0}, ...}
（k 英文键；p 省名；v 数值；t 剩余旬数，-1=直到取消；n 已生效旬数，0 表示尚未生效过 → 一次性效果在 n==0 时做）。
`sim.py policy --set 加派:北直隶=0.1 --turns 9` 只登记、不推进回合（有备份，可 undo）；下一次 act 结算时起效。
旨意落点也经 w["abm"] 传给 ABM：w["abm"]["inj"] = {省: {"g": 实数石, "s": 实数两}}（赈灾）；w["abm"]["e02"] = 1（查案 E02 告成）。用完即删。

| 政令 | 键 | 省 | v | 默认旬数 | ABM 里做什么 |
|---|---|---|---|---|---|
| 加派 | levy | 三省 | 0.05–0.5 | 36 | 本省应纳田赋 ×(1+v)；回写完纳系数 ×(1+v) |
| 蠲免 | juanmian | 三省 | 0.1–1.0 | 12 | 应纳 ×(1−v)；首旬旧欠 ×(1−v)、全省不满 −10v；系数 ×(1−v) |
| 清丈 | qingzhang | 三省 | 0.2–1.0 | 18 | 每旬把民户黄册田向「实田×登记率上限」拉近 v/剩余旬；士绅、地主被清出的户不满 +qz_anger |
| 开中 | kaizhong | 宣大 | 1 | -1 | 打开 P2 的开中运粮；账本太仓每旬 −kz_salt 万两（运司盐银少收） |
| 清勾 | qinggou | 三省 | 0.1–1.0 | 9 | 本省流民中的军户每旬以概率 v 勾回原籍县在籍、till=settle_till（屯田）、不满 +qg_anger，同里在籍户 +qg_anger_li；宣大勾回丁数 → 账本宣大兵、北直隶 → 京营 |
| 一条鞭 | tiaobian | 三省 | 1 | -1 | 本省役银总额改按黄册田摊（总额不变，佃户少、田多者多）；士绅优免减半；首旬士绅不满 +tb_shen_once，此后每旬 +tb_shen |

## T-a policy_apply(S, w, ctx)（step 里在 absorb 之后、disband 之前调用）
读 w["abm"].get("pol", {})：
- ctx["levy"], ctx["juan"]：长度 3 数组（无则 0）；ctx["tiaobian"]：长度 3 bool；ctx["kaizhong"] = 有开中政令 或 w["abm"].get("kaizhong")。ctx["qinggou"]：长度 3（v 或 0）。
- 一次性（n==0）：蠲免 → 本省 h arrear ×(1−v)、在籍+流民 anger −10v；一条鞭 → 本省士绅 exempt ×0.5（记在 ctx["tb_new"]）、士绅 anger +tb_shen_once。
- 持续：一条鞭每旬本省在籍士绅 anger +tb_shen；清丈见下。
- 清丈：本省在籍、kind∈{自耕农,地主,士绅,商人,胥吏} 的户：target = land_real × qz_ratio[kind]（自耕农/地主/商人/胥吏 1.0，士绅 1.0）——但士绅身上因诡寄多挂的 land_reg（land_reg>land_real）要还回：多出的部分按比例退回本县 land_reg<land_real 的民户（按缺口比例），再把各户 land_reg 向 target 拉 step=v/max(t,1)（t=-1 时按 1/18）。被调高 land_reg 的士绅/地主 anger +qz_anger×(调高比例>0)。ctx["qz_gain"]（长度 3，实数两：黄册税额增量 Σ Δland_reg×tax_rate×wt）。
- 末尾：各条 n+=1；t>0 的 t−=1，减到 0 即删除。
- 返回值无；不改 S 以外的东西，只改 w["abm"]["pol"]。

## T-b qinggou(S, ctx) 与 e02_return(S, w, ctx)
- qinggou：对 ctx["qinggou"][省]>0 的省：status==2 且 kind==军户 且 prov==省 的户以概率 v 勾回：status→0、county=home、till=settle_till、landlord=−1、anger +qg_anger；被勾户所在里（li）其余在籍户 anger +qg_anger_li。ctx["darmy"] = 长度 3，Σding×wt/1e4（万丁）。
- e02_return：若 w["abm"].get("e02")：北直隶（省 0）庄田主 land_real 总量的 e02_frac 作为可退田预算；其佃户（landlord 是北直隶庄田主、status0）随机排序，逐户把其 till 亩数从该庄田主名下划给本户（不超过预算、不超过该庄田主剩余 land_real）：本户 kind→自耕农、landlord=−1、land_real=land_reg=till、exempt=0、anger −15；庄田主 land_real 相应减。删 w["abm"]["e02"]。ctx["e02_n"] = 户数×wt。

## T-c relief_inject(S, w, ctx)
若 w["abm"].get("inj")：对每省 {"g": 石, "s": 两}（实数）：
- 粮：换成代表户单位（÷该省 wt），按各县「hung>0.1 的在籍+流民口数」比例（全为 0 则按口数）加到 c["mstock"]（进县市场，平价出粜由调价自然体现）。
- 银：换成代表户单位后，平均发给本省 status∈{0,2} 且 hung>0.05 的户（无则发给银最少的 10% 户）。
- 删 w["abm"]["inj"]。ctx["relief"] = 长度 3（实数石+两之和，供主因）。

## 我来做
sim.py：policy 子命令（只在 argv 含 policy 时登记）、政令登记进 EDICTS（cat="政令"，不进 act 的 TYPES）、赈灾/E02 落点、回写 dtc/darmy；socsim：taxes 乘 levy/juan、役银一条鞭重摊、系数、开中盐银、主因；测试；GM说明（dev）。
新参数（游戏假设）：qz_anger 10、qg_anger 20、qg_anger_li 3、tb_shen_once 15、tb_shen 0.3、kz_salt 0.5 万两/旬、e02_frac 0.3。
