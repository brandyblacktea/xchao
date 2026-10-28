# 金标对拍（W2）

> 「引擎一行不改」（工单 §0 一）意味着网页端与线上共用同一份 Python 规则源。
> 那就必须有一条随时能证明「两边跑出来的东西逐字节一样」的通道——就是这个目录。

## 它是干什么的

同一串命令跑两遍，逐字节比：

| 腿 | 怎么跑 | 用来 |
|---|---|---|
| **根目录 Python** | `python3 sim.py --world … <argv>` 直接子进程 | 导出金标（`_golden/*.json.gz`） |
| **网页引擎** | `api/engine/index.py` 的 `run()`——**就是部署上去的那份函数**，只跳过 Vercel 的 HTTP 外壳 | 对拍 |
| 线上函数 | 真 HTTP 打 `ENGINE_BASE_URL/api/engine` | 上线后复核（`--transport http`） |

每一步记五样东西，全都要逐字节相同：

- `stdout`、`rc`（退出码）、`stderr`
- `world_text`（整份 `world.json` 原文）
- `log_sha256`（整份 `log.md` 的 sha256；失败时另给 `log_line` 便于人读）
- `files`（目录清单）与 `backups`（**摘掉时间戳**只留回合后缀，否则两次运行必然不同）

命令串直接复用 `tools/regress.py` 的 `gen_cmds`——含报错用例（`--target E99`、缺 actor、
非五类、`undo` 无备份、`init` 已存在等），口径与既有对拍完全一致。

## 怎么用

```bash
# 导出（覆盖同名金标）
python3 tools/golden/gen.py --gen --seeds 1-20 --turns 120

# 对拍（CI 跑这个；默认用 api/engine/index.py 的 run()）
python3 tools/golden/gen.py --check --seeds 1-20 --turns 120

# 生成后立刻对拍：顺带证明金标自身可复现
python3 tools/golden/gen.py --gen --check --seeds 1-20 --turns 120

# 上线后复核线上函数（CI 里没有 token，故不默认跑）
ENGINE_BASE_URL=https://… ENGINE_TOKEN=… \
  python3 tools/golden/gen.py --check --transport http

# 排错：保留沙盒复盘
python3 tools/golden/gen.py --check --seeds 3 --keep
```

常用开关：`--modes legacy,bal`（默认两个都跑）、`--jobs N`（并行）、`--max-report N`
（每个失败用例列几条差异）、`--allow-stale`（引擎指纹变了仍强比）。

## 规矩

- **只写 `_golden/`。** 金标是 `_golden/<模式>-s<种子>.json.gz`，沙盒是
  `_golden/_sandbox/`，两者都已在 `.gitignore` 里。仓库其他文件一概不碰，线上不碰
  （`--transport http` 除外，且必须显式指定）。
- **金标不是源码。** 它记着十个引擎文件的 sha256；引擎一改，`--check` 会直接报
  「金标过期」要你 `--gen` 重做，而不是悄悄比出一堆差异。这是刻意的：
  工单 §0 的流程是「先改 Python → **重做金标** → 对拍 → 再上网页」。
- **不自己造底本。** 模块套件的底本（`XCHAO_TEST_BASE`）只能由产品方提供，见下面一节。

## 模块套件接线（`suite_runner.py`）

`tools/` 下 23 个检查套件硬依赖仓库外的只读底本副本，拿不到就跑不了（工单 §2 坑 5：
它们对存档内容的假设很具体，**凑不出来，也不许凑**）。所以这里只做接线，不碰套件本身：

```bash
python3 tools/golden/suite_runner.py                  # CI 跑这个
python3 tools/golden/suite_runner.py --include-slow   # 连长跑类一起
python3 tools/golden/suite_runner.py --fail-on-skip   # 底本到位后做严格门禁
```

| 情况 | 行为 |
|---|---|
| 有底本 | 真跑，绿了 `PASS`，红了 `FAIL` 并**非零退出** |
| 无底本 | `SKIP`，写明缺哪个目录、该设哪个环境变量；退出码 0（不阻塞 CI） |
| 要真模型（z4/o3/o4_redteam） | `SKIP`，说明缺 `XCHAO_PI` 或模型 key |

**关键口径**：`SKIP` 一定会出现在报告里，并单独列一段「这些**没有**跑过，不得计入通过」。
CI 的 Job Summary 整段贴出本脚本输出，所以那就是给人看的证据——不是静默通过。

底本路径：`XCHAO_TEST_BASE`（a–z、o 系列，缺省 `/workspace/xchao-sim-archive/20261022-120810`）
与 `XCHAO_TEST_BASE_R1`（e1/h1/h2，缺省 `/workspace/xchao-sim-testbase/20261023-live-R1`）。

> 注：`tools/z_common.py` 与 `tools/h1_checks.py` 读的是**同一个** `XCHAO_TEST_BASE`
> 环境变量，只是缺省值不同（前者指 archive、后者指 R1）。本脚本为两者分别提供
> `XCHAO_TEST_BASE` / `XCHAO_TEST_BASE_R1` 两个入口，按套件所属组注入，故两组底本
> 落在不同路径时也能各自跑对。

## 文件

| 文件 | 作用 |
|---|---|
| `harness.py` | 用例准备、两条腿、记账与比对、金标存取 |
| `gen.py` | CLI：`--gen` 导出 / `--check` 对拍 |
| `suite_runner.py` | 23 个模块套件的接线（有底本就跑、没底本就明确跳过） |
