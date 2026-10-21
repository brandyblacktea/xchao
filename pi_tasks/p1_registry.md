任务（只改 /workspace/xchao-sim-dev/sim.py 一个文件；不要改其它文件，不要运行 git）：把「旨意类型」重构成单一注册表，使 TYPES、act 子命令的 argparse 参数、HANDLERS 都由它生成。

硬性要求：行为与输出必须逐字节不变（包括 `python3 sim.py --help`、`python3 sim.py act --help` 的输出、所有报错文字、JSON 输出）。只用标准库。

具体做法：
1. 删掉第 17 行的 `TYPES = [...]` 和第 500 行的 `HANDLERS = {...}`。
2. 在五个 do_* 处理函数之后（原 HANDLERS 位置）新增一节 `# ---------------- 旨意类型注册表 ----------------`，包含：
   - `ACT_ARGS`：act 子命令的全部参数，列表，每项 `(flags元组, kwargs字典, 用到它的旨意名集合或 None 表示通用)`，次序与现 main() 里 add_argument 的次序完全一致（--type, --target, --amount, --actor, --note, --src, --need, --level, --mode, --post, --faction, --grain, --troops, --on-done, --seed, --text），kwargs 原样照抄（含 help、default、choices、dest、type、action、required）。choices=list(LEVEL_DC) 照写。
   - `EDICTS`：有序列表，每项 dict：`{"name": "拨款", "cat": "旨意", "fn": do_bokuan, "doc": "一句中文说明"}`，次序 拨款、任免、赈灾、出兵、查案。"cat" 取值说明写在注释里：「旨意」= 掷骰并推进一旬；「政令」= P3 预留（只登记政策参数、不推进回合，如 加派/蠲免/清丈/开中/清勾），现在一项也不加。
   - `def register_edict(name, fn, cat="旨意", doc="", args=())`：追加到 EDICTS 并重建 TYPES/HANDLERS（供以后 socsim/政令登记用）；args 为该类新增的 act 参数（同 ACT_ARGS 项格式），追加到 ACT_ARGS 末尾。
   - `def _rebuild()`：`TYPES = [e["name"] for e in EDICTS if e["cat"] == "旨意"]`，`HANDLERS = {e["name"]: e["fn"] for e in EDICTS if e["cat"] == "旨意"}`（用 global 赋值），模块加载时调用一次。
   - `def add_act_args(p)`：遍历 ACT_ARGS 调 `p.add_argument(*flags, **kw)`。
   - 「用到它的旨意名集合」按现有代码真实使用情况填：例如 --need/--on-done 只有拨款，--grain 只有赈灾，--troops 只有出兵，--mode/--post 只有任免，--faction 拨款/任免/赈灾/出兵/查案都读，--src 拨款/赈灾/出兵/查案，--level 全部。仔细对照每个 do_* 函数里读 a.xxx 的情况。
3. main() 里 act 子命令改为 `p = sp.add_parser("act"); add_act_args(p)`，其余子命令不动。注意原代码 add_argument 中有一行两个调用（如 `p.add_argument("--target"); p.add_argument("--amount"); ...`），次序以出现先后为准。
4. cmd_act 仍用 `TYPES` 和 `HANDLERS[a.type]`，报错文字不变。
5. 改完后自己验证：`python3 -c "import ast,sys;ast.parse(open('sim.py').read())"`，以及 `python3 sim.py --help` 与 `python3 ref/sim_ref.py --help` 输出一致、`python3 sim.py act --help` 与 `python3 ref/sim_ref.py act --help` 一致（用 diff）。不要运行会写 world.json 的命令。
完成后只回复：改了哪些行、两项 diff 是否为空。
