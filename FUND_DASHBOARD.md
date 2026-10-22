# 皇家基金会面板 · 刷新说明（给接手的 bot，建议苏婉诗；魏芷凝可代办）

面板（Page）：皇家基金会面板（即内帑皇产总会）
- canvas_id：`390d1601-c93a-4f07-903c-be9434c8b190`
- 链接：https://cursor.com/canvas/store-fd7832bf-9451-41c5-9911-95efc4c8064c/390d1601-c93a-4f07-903c-be9434c8b190

## 何时刷新
以下任一情况发生后刷新一次：
- `/workspace/xchao-status/` 里的苏婉诗.md、总会章程素材、刘飞燕.md、顾惜珠.md、沈清漪.md 有更新；
- X朝模拟每结算完一旬（内帑、皇庄案进度、庄田会变）；
- 10/25 皇庄、皇店清单到了之后（见文末「清单到后」）。

## 刷新只需两步

1. 运行这一条命令（只读线上数据，生成整份画布源码）：

   ```
   python3 /workspace/xchao-sim-dev/tools/fund_dashboard_data.py --tsx /workspace/xchao-sim-dev/fund_dashboard.canvas.tsx
   ```

   成功时 stderr 会打印「已写 …（取数 …）」。如果报「持续变动」，说明有人正在改文件，等一分钟再跑。

2. 调用 WriteCanvas 覆盖原页面：
   - 工具：`WriteCanvas`。它在 `cursor` 命名空间。如果你能直接调用 WriteCanvas，就直接调；只能走 CallDynamicTool 时，用 namespace `cursor`、toolName `WriteCanvas`。
   - `canvas_id`：`390d1601-c93a-4f07-903c-be9434c8b190`
   - `contents`：`/workspace/xchao-sim-dev/fund_dashboard.canvas.tsx` 的全文，原样照贴，不要删改。先用 Read 读出这个文件。
   - `title`：不填，保留原标题。
   - 注意：`$file:` 自动展开对 cursor 工具无效，contents 必须贴全文。

   返回里有 URL 就说明刷新成功。如果报类型错误，不要手改生成的文件，去改 `tools/fund_dashboard_data.py` 里的 `CANVAS_TEMPLATE` 或 `canvas_view()`，重跑第 1 步。

## 规矩
- 绝不修改 `/workspace/xchao-status/`、`/workspace/xchao-sim/`、`/workspace/ming.json` 里的任何文件。这些归别的 bot 管。也不要在 xchao-sim 跑 act、policy、undo、month、play、init 等会写入的命令。脚本只把数据复制到 `/tmp/xchao-fund/`，在副本上读。
- 不编数字。面板上的数都来自：world.json 的内帑；abm_state.npz 里庄田主的田亩和佃户（属于模拟估算，不是正式清单）；状态文件里的原句和日期。没有数据的栏目自动不显示。底部的「尚无数据」列出还缺的项。
- 班子职务（总裁、COO、CFO、CIO）写在脚本的 `PEOPLE` 表里，有人事变动就改那张表。

## 清单到后（需要改脚本）
10/25 的皇庄、皇店清单，以及陆清晏的账册、季报、分红，沈知微的招租和卖股，林知夏的购置清单，一旦有了文件或写进 world.json，就在 `extract()` 里加读取，在模板里加对应栏目。同时把 `missing` 里相应的「无」去掉。改完提交 git，再按上面两步刷新。
