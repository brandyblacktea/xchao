你是代码审稿人，只读，不要改任何文件，不要读 pi_logs/ 目录（很大）。
读 socsim.py 里 P2 部分（step、junxu、demography、aggregate、soc_summary，以及文件末尾 market/lending/land_shift/migrate/revolt/disband 各节）和 p2_design.md 的「审稿修订」节；sim.py 里只看 abm_writeback 与 settle 中 rebel 循环。
找出真实 bug（最多 8 条，每条 ≤3 行，给出行号与修法）：数组下标/掩码错位、dtype 溢出（int8 kou 等）、跨省 wt 换算错误、同一户被多次转移导致的守恒破坏、确定性（同种子同结果）被破坏、在 ABM 关闭时会改变 sim.py 行为的地方。没有把握的不要报。中文。
