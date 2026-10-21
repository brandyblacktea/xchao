你是技术文档作者。工作目录 /workspace/xchao-sim-dev。只读 p3_design.md、socsim.py 里 "P3" 字样附近的代码（用 grep -n "P3\|policy_apply\|qinggou\|e02_return\|relief_inject\|qz_\|qg_\|tb_\|kz_salt\|e02_frac" socsim.py 定位，按行号小段读，不要通读全文件）和 sim.py 里 cmd_policy 函数与 "ABM_PROVS" 登记段。不要读 pi_logs/、p2_design.md、socsim_spec.md 全文。
任务：在 socsim_spec.md 末尾**追加**（用 shell 的 cat >> 追加，不要改动已有内容）一节「## P3 政令与旨意落点」，中文，≤60 行：
1) 政令数据结构 w["abm"]["pol"] 与 policy 子命令用法（登记不推进回合、可 undo、ABM 关时拒绝、同键再设保留 n）；
2) 六项政令表（键、省、取值、默认旬数、在 step 里的位置与作用），以代码实际为准（例如清丈怨按 qz_anger×step 摊、加派/蠲免乘在 coef 夹值之外、一条鞭役银按黄册田重摊总额不变）；
3) 赈灾 inj 与 E02 落点、回写 dtc/darmy；
4) P3 新参数表（名、默认、作用，标「游戏假设」）。
与设计文档不一致处以代码为准并注明。最后用中文 ≤5 行汇报。
