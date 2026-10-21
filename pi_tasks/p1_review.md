只读审查任务（不要修改任何文件，不要运行 git，不要运行会写 world.json 的命令；可以在 /tmp 下建临时副本自测）。
审查 /workspace/xchao-sim-dev/pi_tasks/sim_diff.patch（ref/sim_ref.py → sim.py 的改动：旨意注册表 + ABM 钩子）以及 socsim.py 的 save/load/init/step/absorb_ledger_shocks。
重点找真实缺陷（不要泛泛建议）：
1. ABM 关闭时是否有任何路径会改变旧行为/输出（含 --help、报错、backups 修剪、undo、init）。
2. ABM 开启时 world.json 与 abm_state.npz 是否总是一份一致快照：act / event / undo / init --force / abm on / abm off / 备份修剪（超过 10 份）/ 进程中途崩溃（npz 先写、world 后写）各情形。
3. settle 中 ABM 分支：税入、民心增量、灾旗处理是否与 spec 一致；有无重复计算。
4. socsim.step 的随机数是否只依赖 (seed, turn)，同旨重下是否必然同结果。
输出：按严重度列出问题（文件:行、现象、触发步骤、建议修法），最多 10 条；没有问题就说没有。
