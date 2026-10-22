# X朝国势面板 · 刷新说明（给接手的 bot，例如魏芷凝）

面板（Page）：X朝国势面板
- canvas_id：`be2f5ad1-b7fb-4c1f-893b-216a9a879b94`
- 链接：https://cursor.com/canvas/store-fd7832bf-9451-41c5-9911-95efc4c8064c/be2f5ad1-b7fb-4c1f-893b-216a9a879b94

## 何时刷新
每结算完一旬（`sim.py act` / `play` 推进回合之后），或登记、取消政令之后，刷新一次。不推进回合的时候不必刷新。

## 刷新只需两步

1. 运行这一条命令（只读线上数据，生成整份画布源码）：

   ```
   python3 /workspace/xchao-sim-dev/tools/dashboard_data.py --tsx /workspace/xchao-sim-dev/dashboard.canvas.tsx
   ```

   成功时 stderr 会打印「已写 …（第N回合 …，取数 …）」。如果它报「线上目录持续变动」，说明有人正在部署，等一分钟再跑。

2. 调用 WriteCanvas 覆盖原页面：
   - 工具：`WriteCanvas`。它在 `cursor` 命名空间。如果你能直接调用 WriteCanvas，就直接调；只能走 CallDynamicTool 时，用 namespace `cursor`、toolName `WriteCanvas`。
   - `canvas_id`：`be2f5ad1-b7fb-4c1f-893b-216a9a879b94`
   - `contents`：`/workspace/xchao-sim-dev/dashboard.canvas.tsx` 的全文，原样照贴，不要删改。先用 Read 读出这个文件。
   - `title`：不填，保留原标题。
   - 注意：`$file:` 自动展开只对外部 MCP 命名空间有效，对 cursor 工具无效，所以 contents 必须贴全文。

   返回里有 URL 就说明刷新成功。如果报类型错误，不要手改生成的文件，去改 `tools/dashboard_data.py` 里的 `CANVAS_TEMPLATE` 或 `canvas_view()`，重跑第 1 步。

## 规矩
- 绝不修改 `/workspace/xchao-sim/` 里的任何文件。也不要在那里跑 act、policy、undo、month、play、init、abm、bal 等会写入的命令。脚本只把它复制到 `/tmp/xchao-dash/`，再在副本上跑 `sim.py status`。
- 版式固定在脚本模板里，每次只换数据。走势图要有两个以上的回合点才会出现（来源依次是 log.md 的变化行、backups/ 快照、当前 world.json）。主因、政令表、月账也是有数据才显示。
- 只想要原始 JSON：`python3 /workspace/xchao-sim-dev/tools/dashboard_data.py -o /tmp/xchao-dash.json`。
