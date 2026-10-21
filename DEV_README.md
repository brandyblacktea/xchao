# xchao-sim-dev · ABM 开发副本（P0/P1）
- 线上目录 /workspace/xchao-sim/ 不动；本目录是副本，`ref/sim_ref.py`、`ref/live_world.json`、`ref/live_log.md` 为开工时线上文件的冻结拷贝（对拍基准）。
- `socsim_spec.md` P0 规格（已与 P1 实现同步）；`socsim.py` ABM 本体；`sim.py` = 线上版 + 旨意注册表 + ABM 钩子。
- 测试：
  - `python3 tools/regress.py --turns 150 [--seed N]`：ABM 关闭时新旧 sim.py 逐字节对拍（stdout/stderr/退出码/world/log/备份/目录清单），只写 `_regress/`。
  - `python3 tools/smoke_abm.py --turns 40`：ABM 开启冒烟 + 计时 + undo/快照一致性，只写 `_smoke/`。
  - `python3 tools/abm_longrun.py --years 10 [--no-events] [--no-abm]`：进程内长跑，不写文件。
- Pi：`python3 tools/pi_run.py <阶段> <标签> <provider> <model> <prompt文件> [超时秒]`，`--mode json`，用量追加到 `pi_usage.jsonl`，原始日志在 `pi_logs/`，任务书在 `pi_tasks/`。
- 历史见 `git log`。
