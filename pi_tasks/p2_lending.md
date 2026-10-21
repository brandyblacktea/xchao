你是 numpy 开发者。工作目录是 /workspace/xchao-sim-dev。先读 p2_design.md（P2 契约，含「审稿修订」节，以修订为准）和 socsim.py（现有代码与 PARAM 表，P2 参数已登记；用 par("名") 取参数，常量 ZG/DIAN/DIZHU/SHEN/ZHUANG/JUN/SHANG/LI、ST_ZAI/ST_TAO/ST_LIU/ST_LUAN、LENDERS、H_COLS、months_to_harvest 等直接 from socsim import *）。
规则：
- 只新建一个文件 p2parts/lending.py，第一行 `from socsim import *`，内含要求的函数（及必要私有辅助函数，名以 _lending_ 开头）。不要修改 socsim.py 或任何其他文件。
- 全向量化（numpy bincount/掩码），县循环可接受（县数 38），不准对户循环。随机数只用 ctx["rng"]。写回 S["h"] 列时保持 H_COLS dtype（.astype(H_COLS[列])）。
- 守恒：粮/银/田只按契约转移，不凭空产生（契约明说的汇除外）。
- 写完后自测：python3 -c 里 `import json, numpy as np, socsim; from p2parts.lending import *; w=json.load(open("world.json")); S=socsim.init(w); ctx={"turn":0,"month":1,"xun":0,"yi":0,"rng":np.random.default_rng(1),"zai":[False]*3}` 构造必要的 ctx 键与一些极端户（比如把部分户 hung 设 0.6、debt 设大、silver 设 0），调用函数，打印守恒检查（转移前后总量）与关键计数，确认无 NaN/负存量。跑通即可，测试代码不必存档。
- 最后用中文 ≤10 行汇报：做了什么、自测数字、与契约的任何偏离及原因。

本次任务：在 p2parts/lending.py 实现 lending(S, ctx)：契约 T2 + R3/R4/R5/R8。写 ctx['sold']（长度 3，每省本旬卖田户数×wt）。另提供辅助 credit_limit(S) 返回每户信用额度（land_real×land_price×loan_ltv + kou×credit_kou），供 migrate 复用。
