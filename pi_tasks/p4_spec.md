你是技术文档作者。工作目录 /workspace/xchao-sim-dev。只用 `git diff fc5f333 HEAD -- socsim.py sim.py` 查看 P4 改动（不要通读文件，不要读 pi_logs/、*_design.md、socsim_spec.md 全文），必要时用 grep -n 定位小段。
任务：用 shell `cat >>` 在 socsim_spec.md 末尾追加一节「## P4 平衡」，中文，≤45 行，不改已有内容：
1) 平衡开关 w["bal"]（sim.py balance on/off，只在 argv 含 balance 时登记；关时旧行为逐字节不变）：逐条列出开关下的账本规则（税入系数、rebel_tick 生灭与势极后果及 ko≤36 上限、查案经费、待圣裁逾期了结、丰年）；
2) ABM 侧 P4 改动：rent_rate 按省、side_income、levy_anger、危机折减 crisis_*、赈粮直放 relief_direct、开局配佃消除超租、账本人口冲击（w["abm"]["lpop"]）折成户减口；
3) P4 新/改参数表（名、默认、作用，标「游戏假设」）。以代码为准。最后中文 ≤4 行汇报。
