只读审查（不要修改/创建任何文件，不要运行任何命令，只用 read 读下面两个文件，读完直接作答）：
- /workspace/xchao-sim-dev/pi_tasks/sim_diff.patch（旧 sim.py → 新 sim.py：旨意注册表 + ABM 钩子）
- /workspace/xchao-sim-dev/pi_tasks/socsim_excerpt.py（socsim 的 save/load/init/step/absorb_ledger_shocks/apply_disaster 摘录）
找真实缺陷：(1) ABM 关闭时任何路径改变旧行为/输出；(2) ABM 开启时 world.json 与 abm_state.npz 不成一份一致快照的情形（act/event/undo/init --force/abm on/off/备份修剪/中途崩溃）；(3) settle 中 ABM 分支税入、民心增量、灾旗有无重复计算或遗漏；(4) 随机数是否只依赖 (seed, turn)。
输出：最多 8 条，按严重度，每条：位置、现象、触发步骤、建议修法；没有问题就说没有。控制在 600 字内。
