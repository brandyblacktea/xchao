# PR #135 第二轮返修，第三轮送审证据

返修基点：`f246427c8e91440abf00a535dc638dc2b01a9a02`。
参照 master：`8c2825debb1c9011d9d8b2e8e6bc88670113e7fb`。
本目录为实现方自测证据，不是委员会独立复验或合并放行。

## 返修范围

- `FunctionRunner.run` 在调用本地真实 `api/engine/index.py:run` 期间，临时适配 `_engine_env`，只补传 `XCHAO_EVLOG_STRICT=1`，退出后还原。生产 manifest 白名单不改。`check_function_strict_env` 拦截真实 `subprocess.run(env=...)` 后照常执行 init，并确认故障注入变量没有传入。
- `archive_prev_events_on_force_init` 的返回目录由 `cmd_init` 交给 `begin`，随 init 事务的 `pre` 一起记在现有 `index.json.recent[0].prev_events` 中。撤销根据该 init 的来源恢复；最大目录号仅用于为封存审计分配新名字。未另建状态机、世界字段或权威数据源，也不按目录号推断来源。每层被撤销新局的 init 作废记录仍保留。
- `check_repeated_init_undo` 完整执行旧局 act → 重开 → 中局 act → 重开 → undo → undo → undo；各层核对 world 字节、全锚表、全部有效步骤，并在该层副本上执行下一道 act 核对 settle 全部旧锚及根锚，检查所有封存局无错误。
- 检查 5 只取第一条实际改变 `prov.浙江.min` 的 settle/abm，核对其自身前因；将含否定条件的完整 `branch_pass` 交给 `chk`，使失败影响进程退出码。

## 复跑命令

以下路径都是独立 Git 检出及测试沙盒；不读取 `/workspace/xchao-sim/`，不使用数据库或线上 API。

```bash
# 独立 master 检出只负责生成参照金标；这里没有用 PR 引擎重建基准。
cd /workspace/pr135-master
python3 tools/golden/gen.py --gen --seeds 1-20 --turns 120

cd /workspace/pr135-repair
XCHAO_EVLOG_STRICT=1 python3 -B -u tools/golden/gen.py --check --ignore-events --allow-stale --seeds 1-20 --dir /workspace/pr135-master/_golden --transport function
XCHAO_EVLOG_STRICT=1 python3 -B -u tools/golden/gen.py --check --ignore-events --allow-stale --seeds 1-20 --dir /workspace/pr135-master/_golden --transport direct
XCHAO_EVLOG_STRICT=1 python3 -B -u tools/j2_auto_ab.py --ref-dir /workspace/pr135-master
# legacy、bal 各 seed=1,2,3；逐个执行，避免共享 _regress 沙盒。
XCHAO_ALLOW_ANY_DIR=1 XCHAO_EVLOG_STRICT=1 python3 -B -u tools/regress.py --mode legacy --seed 1 --turns 120 --ignore-events
XCHAO_EVLOG_STRICT=1 python3 -B -u tools/j2_checks.py --skip-regress
XCHAO_EVLOG_STRICT=1 python3 -B -u tools/j2_revision_mutations.py
```

J2 主套件本次在 `/workspace/pr135-j2-suite/` 的相同源码副本执行，自带四项变异只改该副本；原分支树供并行对拍使用。新增负例脚本每一例也复制单独临时树，不污染待审源码。检查 1 的 regress/金标单独执行，`--skip-regress` 的主套件只代表检查 2–10 和返修回归，不借其结尾“全部 10 项”的旧文案宣称检查 1 已执行。

原生金标脚本的 function、direct 结果分别保存，均开启 STRICT；function 使用本次随代码交付的测试适配，并非上轮审阅进程临时包装 manifest 的结果。HTTP 路径未执行。`--allow-stale` 只跳过制品摘要不匹配，未修改 manifest 或冻结制品。

正向检查除检查 9、检查 6 逐条点名的预期 void_unknown 外全程 STRICT=1；正向无意外 `errors.jsonl`，错误扫描包括封存局。变异的失败及故意错误仅为负例。

## 民心为何同为 70

同一用例、同一起点、同一种子，未更改旨意参数或结算代码。六旬结束浙江民心轨迹：

| 分支 | 第1旬 | 第2旬 | 第3旬 | 第4旬 | 第5旬 | 第6旬 |
|---|---:|---:|---:|---:|---:|---:|
| 不赈 | 65 | 64 | 64 | 64 | 67 | 66 |
| 赈粮 | 69 | 68 | 68 | 67 | 70 | 70 |
| 减税 | 68 | 69 | 69 | 68 | 71 | 70 |

赈粮在 `sim.do_zhenzai` 由 `gain=min(15, round(val/10*2*mult))` 先将民心从 65 加至 69，并登记粮食注入；其后 ABM 两次 -1、随机事件一次 +3，最终 70。减税使用既有 `policy --set 蠲免:浙江=0.5`：`socsim.policy_apply` 首次生效时减免旧欠、在籍/流民不满减 `10*v=5`，其后依 ABM 演化。其民心增量为 +3、+1、0、-1、0、-1，另有同一旬随机事件 +3，最终也是 70。

`min_abm = 100 - anger - min_famine_k*famine`；每旬先由 `absorb_ledger_shocks` 把旨意和随机事件的账本民心差额计入户级不满，并使 `g.min_prev` 对齐账本，再以 `clip(round(min_abm-g.min_prev), -3, 3)` 产生整数增量。减税首旬原始民心约 69.5466，与旧值 65 的差约 4.5466，经取整和每旬 ±3 上限只回写 +3。第六旬赈粮/减税的原始值分别约 69.5687/70.4002，账本为 70/71，分别回写 0/-1，因此都得到 70；这里不是碰到民心 100 的边界，也不能据此断言两种政策效果相同。

`diagnostic.txt` 是同一检查 5 场景的诊断运行；`raw-*.jsonl` 来自测试专用 `sitecustomize` 包装 `socsim.step`，照常执行原函数，仅旁路记录原始聚合值、整数增量、每旬上限与前后基线，不改结算结果。它们用于机制解释，不计作原生金标或额外合并门槛。无钩子的真实轨迹同时见 `j2.txt`。

## 范围与限制

保留上一轮 cmd_open 次序修复、自带四项变异及严格模式边界。本次没有执行 npm typecheck、全量网页单测、真 PG、build、J3、迁移或部署，也不把它们记为通过。第三轮独立复验仍由委员会执行；若第三轮仍不收敛，按规则停报站主与委员会。0-2 不单独合并，仍待委员会 0-3 卡与同分支冻结 v1.3、声明 v1.4、清单一起过审。

## 既有接口与样本交付

`evlog.py` 的引擎接入接口为 `snap`、`delta`、`begin`、`cmd_step`、`step`、`fold_last`、`commit_save`、`archive_prev_events_on_force_init`、`record_undo`；读取/校验接口为 `read_all_lines`、`read_steps`、`verify_log_against_events`。`set_argv/fmt_act` 记录命令文本，`rotate_if_needed/arch_files` 负责轮转。锚前缀表保持为 `active.<id>`、`flags.zai.<省>`、`flags.raid`、`flags.wo`、`abm.inj.<省>`、`abm.pol.<键>`、`bal`。月账和民心重算仍归最后步骤（`fold_last`），本轮未改变步骤划分。

新增一份实际推进到 120 旬的样本（init --legacy 后，120 次顾惜珠拨款试验工程、amount=5、need=5000，无 ABM），`cur-first20.jsonl` 为此时近期日志前 20 行，`index120.json` 为当时完整索引。体积：cur 38,986 B，归档合计 141,438 B，index 10,489 B。同机器各跑一次的 121 条命令总耗时 master 27.126 s、PR 26.608 s；运行时并行有其他验证任务，此单次计时不用于声称性能提升。两侧命令均成功、stderr 空；新侧所有局无 errors.jsonl。详见 `sample120.json`。
