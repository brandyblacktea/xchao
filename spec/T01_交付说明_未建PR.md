# T01 交付说明

> **2026-10-29 第二轮审阅后的补修记录**（见文末「审阅阻塞补修」）：
> - **A-1**（撤销失效不持久）：已修，撤销改为按存档版本**持久关联**到具体操作。
> - **B-1**（超长行切块绕过脱敏）：已修，超长无换行行改为**整行丢弃**并留可见占位。
> 两条审阅诊断均由失败转为通过，断言未改动。

## 关于 PR 创建

第一轮我确实没能用工具建 PR：`ManagePullRequest` 在**判定仓库归属（GitHub/Origin）**
时被内部 Origin 服务以 401 拒绝（`Invalid internal service header`），工具拒绝猜测后
直接拒绝。这是运行时的平台侧鉴权故障，与 git 凭据无关（`git push`、`gh` 只读都正常）。
**审阅方已代为补建草稿 #20 / #21**，本文件的正文供其引用，不再当作「PR 未建」。

2026-10-29。两个分支都已推送；本环境的 `ManagePullRequest` 工具持续返回
`Missing auth or permission to manage the pull request`（Origin 服务头校验失败），
**PR 未能创建**。下面两份正文与已推送的分支一一对应，贴进 GitHub 即为完整 PR 描述。

---

## PR 1 · T01-A

- 分支：`cursor/t01-consistency-5cac`
- 基线：`a970d8d`
- 最终提交：`b6bcf500d5f01d0fedbe0f31b9348f7cb92e7815`
- 改动：13 文件（新增 6）
- 方案文档：`spec/T01_技术方案_2026-10-29.md`

### 标题

T01-A：分管写权威任职、撤销回执与派单幂等（业务一致性）

### 正文

T01（S0）第一个 PR：只做**业务一致性**修复，对应补充复验 B1/B2/B3。方案见 `spec/T01_技术方案_2026-10-29.md`。

本 PR 不含日志/扫描/子进程环境改动，那一块在 T01-B（无依赖，可并行审阅、任意顺序合并）。

#### 1. 修复的问题与触发场景

- **B1 分管微调被投影覆盖**：提交 `set-authority field=roster.fen` → 接口回 `applied=true`，重读 `world.roster[秦惊鸿].fen` 仍是「戎政」。
- **B1' 同批「判定项 + 分管微调」静默丢弃**：`unassign` + `roster.fen` 同批，判定成行后微调不生效。
- **B2 已撤销仍显示「已生效」**：微调成功 → 首次响应丢失 → 真实 `undo` → 原页面原幂等键原载荷重试，服务端返回 `voided:true`，页面仍按 `applied` 显示已生效。
- **B3 派单撤销无法识别**：`dispatch` → `undo`（`org_ext` 一字未变）→ 原键重试仍返回 `persisted:true`，无 `voided`。

复现入口：`npx vitest run --config tools/golden/review-batch-13-16.config.ts`（由本 PR 取入，作审阅诊断）。

#### 2. 根因与改法

**B1/B1'**：`writeAuthorityField` 只写 `world.roster[].fen`（投影产物），随后投影从任职重算名册把值覆盖。权威是 `org_ext.appointments[].fen`。
→ 新增 `fen.ts:resolveFenBinding()`，按与投影选主职**同一规则**定位（唯一引擎名 → 在任 → 唯一 primary），不成立则明确拒绝、不猜；写入挪进 `applyChanges`，与结构变更同一遍、同一 revision、同一回滚。非主职兼任条不动。TS/Python 两侧在有 `org_ext` 时拒绝写 `roster.fen`（单写源）。同批微调改由 `applyChanges` 写进结算后要落库的 `outcome.ext`。核对阶段跑同一套绑定校验。

**B2**：组件不读 `voided`。→ 回执解释抽成纯函数 `receipt-view.ts`，新增 `voided` 状态：显示「回执已失效（历史记录）」+ 原因、用回执里的当前版本刷新、**保留待执行方案**、不自动换键重投。

**B3**：`dispatch` 复用了组织锚点，而派单不改组织。→ 回执改记**世界状态证据**（动作前后规范化摘要 + 回合）：当前 world 摘要 == `preDigest` 或回合 < `turnAfter` 即判已撤销；组织锚点保留为第二判据；不用 `save.version`。两路由合并到 `replay-guard.ts`。不重派单、不重扣款、不重掷。

##### 开发中自查并修掉的一个缺陷（`90957e0`）

微调分支先 `writeAuthorityField(world, …)` 就地改 `auto.cfg` 再算回执；`worldBefore` 若只是同一引用，`preDigest === postDigest`，判据 ① 对**任何**正常回放都成立 → 有效回执全被误报成已撤销。已改为深拷贝，并加回归用例（断言 `preDigest !== postDigest` 且 `voided === false`）；变异验证：改回同一引用该用例立刻红。

#### 3. 与另一 PR / #17

- 与 T01-B 无依赖，同以 `a970d8d` 为基。
- 与 #17：未触碰 portrait 文件、`src/db/schema.ts`、`drizzle/`、`characters-view.tsx`、`meeting-panel.tsx`；**无迁移、无编号占用**。

#### 4. 实际运行的测试（全部在该分支上跑过）

| 命令 | 结果 |
|---|---|
| `vitest --config tools/golden/review-batch-13-16.config.ts` | 修复前 14 通过/2 失败 → **16/16** |
| `npm run typecheck` | 通过 |
| `npm test` | **616/616**（基线 603 + 新增 13） |
| `npm run build` | 通过 |
| `text_diff.py` | **401/401** 逐字段相同 |
| `regress.py --turns 120 --mode legacy` | `IDENTICAL` |
| `regress.py --turns 120 --mode bal` | `IDENTICAL` |
| `golden/gen.py --gen --check --seeds 1-20 --turns 120` | **40/40 IDENTICAL**（313.0s） |
| 真 PG 16 `check-postgres-concurrency.ts` | **7/7** |
| 真 PG 16 `check-t01-postgres.ts`（新增） | **10/10** |

未跑/跳过：真机浏览器验收（独立 PGlite + 独立端口 3101，由子代理执行，见 §验收状态）；口令后正式验收按 SPEC §5.8 只由站主做；外部底本套件未跑（无底本）。

#### 5. 迁移、兼容、回滚

- **无迁移**，`drizzle/` 未改，`org_ext` 结构未变。
- `receipt` 存在既有 `idempotency.response`（jsonb）；旧回执缺该字段时退回原组织锚点判据，不谎报失效。
- `roster.fen` 与任职 `fen` 不一致的旧档：下次投影以任职为准，无需回填。
- 回滚：`git revert` 即恢复原行为。

#### 6. 未解决与证据边界

- 未做 T04 统一执行服务重构（不在本卡范围）。
- 判据依赖「undo 用备份替换整份 world」语义；若改成增量回滚需同步调整（注释已写明）。
- 本 PR 不涉及任何凭证/日志问题（那在 T01-B）；全部测试用合成样本，未读取真实凭证。
- 世界摘要取整份 world，回放时算一次 sha256；本档量级可忽略，未做缓存。

---

## PR 2 · T01-B

- 分支：`cursor/t01-logging-5cac`
- 基线：`a970d8d`
- 最终提交：分支 HEAD（`git rev-parse cursor/t01-logging-5cac`），同上不写死。
- 方案文档：`spec/T01-B_技术方案_2026-10-29.md`

### 标题

T01-B：输出落盘前脱敏、扫描器精确边界、子进程环境白名单

### 正文

T01（S0）的日志与运行边界修复，对应补充复验 B4/B5 与审计 §5.7。方案见 `spec/T01-B_技术方案_2026-10-29.md`（本 PR 自包含）。

与姊妹 PR（业务一致性 B1–B3）**无依赖**，同以 `a970d8d` 为基，可并行审阅、任意顺序合并。

#### 1. 修复的问题与触发场景

| 缺陷 | 复现（修复前） |
|---|---|
| **B4 先写原文后清洗** | 假 `pi` 进程 stdout 带合成凭证后 `os._exit(9)` → 日志文件里留着原文；异常退出时清洗从不执行 |
| **B5 整行豁免** | 同一行既写 `category=example` 又带 `sk-` 形态串 → 「干净」、退出码 0 |
| **B5 dotenv 缺口** | 同一合成串写进 `.env.local` → 「干净」、退出码 0 |
| **B5 静默跳过** | 45 MB 日志末尾带凭证 → 「干净」、退出码 0 |
| **子进程环境** | `callLocal` 只 `delete env.DATABASE_URL` 就整体继承，玩家 Key/其它 token 仍被继承 |

#### 2. 根因与改法

**B4**：`pi_run.py` 把子进程 stdout/stderr 直连日志文件，退出并解析后才 `scrub_file`；非 `TimeoutExpired` 的异常没有 `finally`。
→ 新增 `_ScrubWriter`，输出**逐块脱敏后才落盘**（按换行边界保留不落盘的尾部，避免凭证被块边界切成两半；无换行时最多攒 1 MB）；`.txt` 先 `scrub` 再创建；`finally` 与 `except BaseException` 兜底再抹；改用 `Popen` + 两路 pump 线程（只读一路会把另一路管道堵死）。

**B5**：`PLACEHOLDER` 按**整行**豁免；`walk` 不含 `.env*`；超大文件/读失败/历史失败一律静默 `continue`/`return []`。
→ 只看**命中的那段凭证本身**是否占位符（行内其它文字不参与）；明确覆盖 dotenv；超大文件改流式扫描；失败记 `incomplete`，结论打印「**未完整扫描**」并以 1 退出；**命中只输出 `路径:行号` + 规则名，不打印任何片段**。白名单分「整文件（测试样例）」与「按命中串（文档变量名、本机回环主机）」两档——换真实主机名/真 token 立刻报出。

**子进程环境**：新增 `src/engine-client/child-env.ts:engineChildEnv()`，**白名单**取代删键式黑名单；代理变量保留但剥掉口令；接入 6 个启动点（`callLocal`、meta、open-parse、judge、settle、engine-events）；`api/engine/index.py:_engine_env` 同口径。

**文档**：`spec/密钥与日志.md` 收窄三处超出证据的断言（「没有同步到外部」「没有真 key 进过任何日志目录」「唯一有实际问题的来源」），改为「观察到什么/没查到什么」，外部去向列为待核查。

##### 开发中自查并修掉的两处（`2d174e1`）

1. dotenv 用例原先在**仓库根**写 `.env.local` 再删——万一中断就在仓库里留一份「看起来像真凭证」的残留，正是本卡要治的病。改为在临时目录验同一条遍历规则。
2. 由此暴露扫描器一个真缺陷：`scanFile` 用 `process.cwd()` 算相对路径，而 `scanWorkspace` 可指向别的根。已改为按扫描根计算并统一 `/` 分隔。

#### 3. 与姊妹 PR / #17

与 T01-A 无依赖。与 #17 无交集：未触碰 portrait 文件、`src/db/schema.ts`、`drizzle/`、`characters-view.tsx`、`meeting-panel.tsx`；**无迁移、无编号占用**。`client.ts` 只改环境构造，接口不变。

#### 4. 实际跑的测试

| 命令 | 结果 |
|---|---|
| `npm run typecheck` / `npm run build` | 通过 |
| `npm test` | **621/621**（基线 603 + 新增 18） |
| `regress.py --turns 120 --mode legacy` | `IDENTICAL` |
| `regress.py --turns 120 --mode bal` | `IDENTICAL` |
| `text_diff.py` | **401/401** 逐字段相同 |
| `npx tsx scripts/check-secrets.ts --no-history` | 干净（工作区 444 文件） |
| 四个 B5 探针（同行 example / dotenv / 45 MB / 纯占位符） | 前三个报出（exit 1），占位符仍豁免 |
| 变异验证：写入前脱敏改回直连 | 3 例红 |
| 变异验证：恢复整行豁免 | 3 例红 |
| `npx tsx scripts/check-secrets.ts --no-history` | 干净（工作区 449 文件） |
| `golden/gen.py --gen --check --seeds 1-20 --turns 120` | **40/40 IDENTICAL**（304.7s） |

#### 5. 迁移、兼容、回滚

**无迁移**。白名单只收不加宽：`PATH`/`HOME`/`LANG`/`PYTHON*`/代理仍读得到，`PYTHONHASHSEED=0`、`TZ=Asia/Shanghai` 照旧，所以对拍与线上行为不变（两模式 IDENTICAL 已证实）。`git revert` 即回滚。

#### 6. 未解决与证据边界

- **只保证本机产物不落原文**：不证明 `pi` 自身、外部 Harness 或宿主没有采集/上传——已作为待核查项写进 `spec/密钥与日志.md` §6.4。
- 已产生的历史原文不会被「事后改写」追回；本 PR 只保证从现在起不产生。
- 未改动 `pi_logs/` 的 git 历史（162 MB 仍在历史里，改写历史另排）。
- 未轮换任何凭证（本轮无泄漏证据）；未读取、未输出真实凭证，全部用合成样本。

---

## 验收状态（截至本次交付）

| 项目 | 状态 |
|---|---|
| 复现入口 16 例 | **16/16**（A 分支） |
| 日常单测 | A: **625/625**（54 文件）；B: 621/621 |
| 类型 / 构建 | 两个分支均通过 |
| 两模式对拍（各 150 条） | 两分支均 `IDENTICAL` |
| 文本差分 | 401/401（两分支） |
| 金标 40 例 | A：**40/40 IDENTICAL**（313.0s；UI 重构后再跑一次 **40/40**，302.2s）；B：**40/40 IDENTICAL**（304.7s） |
| 真 PostgreSQL 16 并发 | 7/7（既有）；10/10（A 新增） |
| 真机 HTTP「撤销→原键重试」 | **11/11 通过**（`scripts/acceptance-t01.ts`，真 dev server 3101 + 独立 PGlite） |
| 回执文案真渲染断言 | **9/9**（`tests/org-receipt-view.test.ts`；变异验证：不读 voided → 3 例红） |
| 真机 UI「已撤销回执」 | **未取得**（两轮子代理 + 我自己用 CDP 驱动 Chrome 均无法点击；原因见 §UI 验收卡点） |
| 口令后正式验收 | **未做**（SPEC §5.8：只能由站主本人做） |

> 金标在两个分支上都是 40/40 逐字节相同。未跑的项不写成通过。

## UI 验收卡点（如实记录）

「在真浏览器里点出失效文案」这一项**没有做成**，三次尝试的结论：

1. **子代理第一轮**：卡在「加入方案」后看不到「核对」/「执行」按钮。
2. **子代理第二轮**：报字段下拉「选中状态回退」并声称按钮标签是「送机阁阅（司）」这类文字——
   这些标签在代码里不存在（`org-panel.tsx` 的选项是「可票拟的职务」「留中几旬自动呈御前」等），
   判定为识别错误；它随后用 `expectedSaveVersion: 1` 手搓请求拿到 409 也属自造（存档已推进到 6 以上）。
   **不采信这两条结论**。
3. **我自己用 CDP 驱动 Chrome**（`--headless=new`，真点击、真事件）：定位到根因——
   本沙箱里页面**根本没有注水**：
   - 全文档 385 个节点，带 `__reactProps` 的为 **0**；
   - 唯一的 React 容器是 `NEXTJS-PORTAL`（dev overlay）；
   - 用同样方法打 `/saves`（未经本 PR 改动过的页面）也是 **0**，所以**不是我这次改动引入的**；
   - 生产构建 `next start` 下未登录会 307 到登录页，登录后测需要口令，属站主范围。
   连最简单的「全部/朝廷」筛选按钮点击后 DOM 也不变，因此任何「点出失效文案」的路径都走不通。

**这不等于「界面文案没验过」**：文案由 `tests/org-receipt-view.test.ts` 用
`renderToStaticMarkup` 把**同一个** `ReceiptBlock` 真渲染成 HTML 逐句断言
（含「结论句不能说已生效」），服务端 voided 到页面拿同一个字段的链路由
`tests/t01-consistency.test.ts` 与 `scripts/acceptance-t01.ts` 覆盖。
但**「真浏览器里点一遍」这条证据仍然缺**，需要站主在口令后自测，或在注水正常的机器上补。

`390px 手机布局`同样**未验证**（同上原因）。
