工作目录 /workspace/xchao-sim-dev。不要读 pi_logs/ 目录。只修改 socsim_spec.md 一个文件。
任务：给 socsim_spec.md 末尾追加「P2 机制」一节（中文、简洁，≤120 行），依据 socsim.py 现行代码（以代码为准）和 p2_design.md：
1) 每旬顺序（step 里的实际调用次序）；2) 新状态（C_COLS 的 mstock/inbound/msilver，G 的 tun_stock/pop_prev/reg0，status 0–3 含义）；
3) 各机制一段：market、lending（含卖田）、land_shift（诡寄/投献）、migrate（逃户代赔、流民、落籍、出省）、demography、revolt/disband、junxu/开中；
4) 回写：coef×税基比、人口回写其余诸省、民变立案/加势/平息、ABM 民变只扣其余诸省民心；soc 新字段；
5) P2 参数表：从 PARAM 里 P2 新增的每个参数列 名｜默认｜下限｜上限｜单位/含义｜游戏假设（全部标是）。数值必须与代码一致。
完成后用中文 ≤5 行汇报。
