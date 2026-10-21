任务：在 /workspace/xchao-sim-dev/socsim.py 中实现函数 `init_households(S, w, n, rng)`（替换其中的 `raise NotImplementedError`）。只改这一个函数（可在它上方加私有辅助函数），不要改 socsim.py 其它部分，不要改其它文件，不要运行 git、不要运行 sim.py。
先读：socsim.py 全文（参数表 PARAM、H_COLS、C_COLS、init()），以及 pi_tasks/p0_brief.md 第 3、4 节（字段与初始化规则）。

要求（全部向量化 numpy，不要逐户 Python 循环；按县/按省的小循环可以）：
1. 省户数 = w["prov"][省]["pop"]（万口）×1e4 / par("kou_per_hh")；n 户按省户数比例分配（取整，余数给最大省），各省 wt = 省户数/该省代表户数（float32）。
2. 县：按 par("n_county") 每省若干县，全局县号 0..C-1，S["c"]["cprov"]=县所属省；户均匀随机分到本省各县（county=home）。S["c"]["yield"]=省亩产×(1+U(-s,s))，s=par("yield_spread")；price=省 price0；disaster=0。
3. kind：按 par("kind_share")[省] 的百分比用 rng.choice 抽（概率先归一化）。
4. kou：2–9 的整数，均值约 5（如 clip(rng.poisson(4.0)+1... 自定，但均值须在 4.8–5.2，取整 int8）；ding = max(1, round(0.3·kou))。
5. land_real = par("land_real")[kind][省]×U(0.7,1.3)；佃户 0。地主自种 par("self_till")[省]（不超过其实田），士绅、庄田主不自种；其余户 till = land_real（军户、自耕、商、吏自种）。
   出租田 = 地主(land_real−自种)、士绅与庄田主全部 land_real。按县汇总出租田（按户计，不乘 wt；同省 wt 相同），按丁数比例分给本县佃户成为其 till；若县内无出租田或无佃户则略过（佃户 till=0）。
   每个佃户的 landlord = 本县出租户中按出租田加权随机抽一户的全局下标（int32）；无则 −1。非佃户 landlord=−1。
6. land_reg = land_real × par("reg_ratio")[kind]。
7. grain = kou × par("food_need")/12 × par("grain0_months") × U(0.6,1.4)；silver = par("silver0")[kind] × U(0.5,1.5)。
8. li/jia：每个县内按户随机次序，每 110 户为一里（li 为全局里号 int16），里内前 10 户 jia=−1（里长户，P1 简化：取丁+实田最多者也可，随机亦可），其余按顺序 jia=0..9 每甲 10 户。int8。
9. exempt：士绅 = par("exempt_shen")，其余 0。debt=0, creditor=−1, arrear=0, hung=0, status=0。
10. anger：每省先 N(0, par("anger_noise")) + par("anger_kind")[kind]，再按「口×wt」加权平移，使该省加权平均 = 100 − w["prov"][省]["min"]，裁到 0–100 后再平移一次修正（迭代 3 次即可），最后误差须 <0.05。
11. 所有列按 H_COLS 的 dtype 存入 S["h"]，C_COLS 存入 S["c"]。prov 用 0/1/2 对应 PROVS3。
12. 写完后自测（不写任何文件）：
   python3 -c "import json,socsim,time;w=json.load(open('ref/live_world.json'));t=time.time();S=socsim.init(w);print(time.time()-t, w['abm'], w['soc']); import numpy as np; h=S['h']; print({k:(v.dtype,v.shape) for k,v in h.items()}); print(np.bincount(h['kind']), h['kou'].mean(), np.bincount(h['prov']))"
   并检查：各省按口加权平均不满 = 100−民心；佃户 till 均值大致合理（北直隶十几到二十几亩）。
完成后简短回复：实现要点、自测输出、各省佃户平均 till、各类户均 land_real。
