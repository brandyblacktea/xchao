# TEST_INFRA.md — `xchao-sim` 不透明盒 4 层 E2E 测试架构与四级本地门禁蓝图

> **文档状态**：M0/M1 测试基础设施架构蓝图与四级本地门禁规范（PR #174 / `fix/m1-174-acceptance` 包含首批 `tests/e2e/f11-proxy-cron-tick.e2e.test.ts` 与 `tests/engine-ops-and-auth.test.ts` 等候选改动，**待主理独立复验后合并，尚未进入 `master`**；`TEST_READY.md` 仅在阶段 1 全量 Tier 1–4 E2E 套件齐备后发布；当前派工以 `spec/派单板.md` 为准）。
> **治理依据**：**站主 > `spec/纲领.md`（V1.2.2）> `spec/SPEC.md` 与项目主理/委员会决定**；严格遵守 `CLAUDE.md`、`AGENTS.md`、`.agents/teamwork/ORIGINAL_REQUEST.md` 与 `PROJECT.md` 全部硬红线。
> **基线快照**：`master = e647752`（PR #171）｜PR #174 候选返修分支：`fix/m1-174-acceptance`（承接 `feat/m1-env-gates-hardening`）｜当前规则制品：`v1.5-j1-aa0f6fa`（13 个冻结 Python 文件）｜DB 迁移：`0018`（下一号 `0019`）｜测试基线：172 个 `tests/**/*.test.ts`（PR #174 候选清理 3 个 `t07-p2-*` 死代码测试并迁出有效断言、新增 `tests/e2e/f11-proxy-cron-tick.e2e.test.ts` 与 `tests/engine-ops-and-auth.test.ts`）+ 29 个 `scripts/` 文件（27 个 `.ts` + `check-preview-db.{mjs,d.mts}`）+ `tools/` 对拍/金标/纯自主/反事实套件。

---

## 1. Test Philosophy（测试哲学与防假绿原则）

### 1.1 不透明盒、需求驱动（Opaque-Box & Requirement-Driven）
1. **需求单一真源**：所有 E2E 测试用例的输入等价类、边界条件与预期输出（Oracle），**必须**直接源自 `.agents/teamwork/ORIGINAL_REQUEST.md`、`spec/SPEC.md`、`spec/纲领.md`、`spec/派单板.md` 与活跃设计/准备卡（如 `J5-0`、`J5-P1-V2`、`J6-P/J7`），**不得逆向照抄现有实现细节来凑断言**。
2. **双源预期输出推导（Expected Output Derivation）**：
   - **规则等价类 / 跨版本兼容类**：以对应冻结规则制品（`engine/artifacts/v1.2-s0-a2f4c0c`、`v1.3-z6-210cda4`、`v1.4-j2-4f3cf19`、`v1.4.1-j9-f1bfc0f` 或 `sim.py` 参考实现）的实际可观测输出（`stdout`、`stderr`、退出码、`world.json`、`log.md`、`backups/`、`events/` 因果链）作为权威 Oracle 进行逐字节/结构化比对。
   - **Web / DB / AI / 安全边界类**：以 `spec/SPEC.md` 状态机、HTTP 状态码、错误码（`SAFE_ERROR_NAMES` / `409` / `413` / `422` / `503`）、数据库守恒与行锁语义为权威 Oracle。
   - **非确定性字段隔离**：仅允许对时间戳（如备份名 `world-<ts>-t<turn>.json` 摘取回合后缀）、随机 UUID / 错误追踪号、PID 进行正则/结构化豁免，且必须记录为已知方差；**严禁豁免业务数值、事件顺序或跨 `PYTHONHASHSEED` 字节差异**。

### 1.2 渐进可测性（Progressive Testability）
1. **测试依赖不倒挂**：验证某项特性的 E2E 用例，不得依赖比该特性更复杂或尚未实现的后续里程碑特性。
   - **规则引擎层（Feature 1–4）**：可纯离线通过 CLI / Python 沙盒独立验证，不依赖 Next.js、PostgreSQL 或 LLM Provider。
   - **Web 事务与路由层（Feature 7–13）**：不依赖真 LLM Key（无 Key 时须自动走本地正则/手动表单/模板降级路径）。
   - **未实现特性门控（Feature 5、6、14、15 及 7/8/11 未完工部分）**：按里程碑分批启用（M0/M1 仅运行已实现部分；M2 逐卡解锁 J5→J6-P→J6-E→J7；阶段 1 后续规划解锁 J8 专章隔离试玩；M3 解锁 T08/奏折收件箱与体验尾项；M4 解锁 J10–J14 与 §2.4 掣肘扩展）。禁止在 M1 编写要求后续未实现功能才能通过的“超前必红测试”。

### 1.3 反假绿与合规铁律（Anti-False-Green Principles）
对照 `CLAUDE.md:50-51, 67, 74-103` 与历史事故复盘，所有 E2E 与本地门禁强制执行以下五条红线：
1. **管道必带 `set -eo pipefail` 与显式失败出口**：凡使用 `cmd | tee <log>` 的门禁命令，一律必须先设 `set -eo pipefail`，并用显式 `if ! grep ...; then exit 1; fi` 与 `if grep ...; then exit 1; fi` 做正/负向校验——**禁止直接写裸 `! grep` 或 `grep && ! grep`**（Bash 的 `set -e` 不会因 `!` 取反命令或 `&&` 左侧/取反分支返回非零而中止，后续成功命令会掩盖失败导致假绿）。
2. **严禁伪造 `lint` 通过**：本仓库根目录无 `.eslintrc*`、`eslint.config*`、`biome.json`、`.prettierrc*`（`package.json` 亦无 `lint` 脚本）；任何报告、脚本与门禁不得宣称不存在的 `lint` 已通过，静态类型与路由审计以 `npm run typecheck` + `npm run check:routes` 为准。
3. **严禁将 `SKIP` 计为 `PASS`**：
   - `tools/golden/suite_runner.py` 必须解析真实摘要行（`小结：PASS X / FAIL Y / SKIP Z（共 N）`）与真实退出码，并分列 `PASS` / `FAIL` / `SKIP`：零跳过全通过时成立；存在跳过时如实记为**部分验证**；缺外部底本报 `PASS 0 / FAIL 0 / SKIP 23` **只说明报告机制可用**（外部 23 套件未验证），严禁折算通过率或靠 `grep -q "SKIP"` 判绿；`FAIL > 0`、非零退出或缺失摘要必须失败退出。
   - Tier 3 真 PG 验收中，注入 `DATABASE_URL`、`DATABASE_URL_UNPOOLED`、`TEST_DATABASE_URL` 后，目标 PG 测试文件（如 `stage1-pure-auto-web-guard.test.ts`、`t05-b2-catch-up.test.ts`、`t05-cron-tick-route.test.ts` 等）**必须实现 `0 skipped`**；若仍触发条件跳过，视为门禁配置失败（FAIL）。
4. **严禁代签站主口令后UI验收（SPEC §5.8）**：浏览器/手机登录后的真机实操验收（如「开启商号」「总会注资预览」「J8 隔离试玩」）**仅限站主本人完成**，任何自动化测试或 Agent 不得将其标注为“已通过真人验收”。
5. **严禁触碰 13 个冻结文件、生产环境与已有工作区产物**：测试不得连接 `/workspace/xchao-sim/` 或线上 Neon/Vercel 生产库；本地验收命令应在新建隔离工作区执行，**清理仅针对本次运行的临时目录与日志，严禁使用宽通配（如 `rm -rf .xchao_*.log .pglite*`）或误删源仓库原有产物**。

---

## 2. Feature Inventory & 4-Tier Coverage Matrix（15 项功能全量 4 层 E2E 覆盖矩阵）

> 对齐 `PROJECT.md § Feature Inventory` **全部 15 项功能（#1–#15，0 遗漏）**。
> 为避免与既有 **172 个 Vitest 文件（约 2081 处 `it`/`test` 声明，实测参数化展开 >2300 用例）** 及 **`tools/` 既有 Python 检查脚本**重复建设，矩阵中明确区分「既有测试已覆盖面（不重复造轮子）」与「待补齐的不透明盒 E2E 场景边界」。

### 2.1 四层结构定义
- **Tier 1 — 功能等价类覆盖（Feature Coverage，每项 `>= 5` 类主路径）**：覆盖核心输入等价类、主要业务分支与合法配置模式。
- **Tier 2 — 边界与逆向鲁棒性（Boundary & Negative Robustness，每项 `>= 5` 类）**：覆盖极值（0/负/超限/空串/特殊字符）、非法组合、并发冲突、鉴权拦截、退化降级与错误码精确性。
- **Tier 3 — 跨功能成对组合覆盖（Pairwise Combinatorial，`>= 15` 组）**：覆盖跨模块状态交互与契约接口（引擎 ⇄ 传输 ⇄ DB ⇄ 工作流 ⇄ AI ⇄ 定时/版本门禁）。
- **Tier 4 — 真实端到端应用负载（Real-World Application Scenarios，`>= 8` 个，本蓝图定义 `10` 个）**：模拟玩家/系统连续多轮多模块真实工作负载。

### 2.2 全量 15 项功能 × Tier 1 & Tier 2 覆盖矩阵

| # | Feature（对齐 `PROJECT.md`） | 解锁里程碑 | 既有覆盖（零重复边界） | Tier 1：主路径等价类（`>=5` / 项） | Tier 2：边界 / 逆向鲁棒（`>=5` / 项） |
|---:|---|---|---|---|---|
| **1** | **五类旨意结算引擎（`sim.py`）** | M0/M1（已实现） | `tools/regress.py`、`tools/golden/gen.py`（40 例）、`tests/t01-*.test.ts` | ①拨款（太仓/内帑、E04–E20）；②任免（任/免/兼领）；③赈灾（四省银/粮组合）；④出兵（北虏/倭寇/宗藩）；⑤查案（`常/难/大` 难度 + `魏芷凝` d6 掣肘） | ①金额/兵力 `0`/负数/非数字（`30万` 边界）；②`actor` 缺失/跨派系拒办（rc=3 不写盘）；③目标非法（`E99`）与非五类类别（rc=2）；④`--text` 含特殊/转义字符保真；⑤空备份 `undo`（rc!=0）与连续 10 份边界 |
| **2** | **赏赐 / 募乡兵 / 期约 / 开放旨意 / 总会与商号 Z6** | M0/M1（已实现） | `tools/{s1,s2,x1,q1,o2,z0,z1,z3}_checks.py`、`tools/o4_{balance,redteam}.py`、`tools/z2_longrun.py`、`tools/golden/test_z6_cos.py`、`tests/open-edict-*.test.ts`、`tests/cos-roster.test.ts` | ①赏赐人升忠/赏军升民心/只记账模式；②乡兵募练与出战（`--from 乡兵:省`）；③期约 `qi add/done/extend/set` 游戏时日到期；④开放旨意原语定价与 `spend.src=总会` 结算；⑤Z6 10 家商号 `invest/divest` 与年结分红 | ①违铁律/白得之利（`NOFREE` rc=3）；②世外请求（rc=5 仍可合法处理约定字段）；③超卡数/余额不足拒办；④旧 `v1.2/v1.3` 存档开商号兼容升级（不破坏历史账本）；⑤期约跨旬边界与重复 `qi done` 幂等拒办 |
| **3** | **ABM 社会模拟与 6 类政令（`socsim.py`）** | M1（Py3.12+NumPy2.3.3 复验候选）/ M2 | `tools/abm_longrun.py`、`tools/p4_checks.py`、`tools/smoke_abm.py`、`tests/t03-npz-reader.test.ts` | ①`abm on` 初始化三省 3 万户 `abm_state.npz`；②6 类政令逐一启用（加派/蠲免/清丈/开中/清勾/一条鞭）；③`policy clear` 撤销生效；④`abm off` 停止写入且清理/保持兼容；⑤与 `v1.4.1+` 规则同跑 90 旬数值守恒 | ①ABM 关闭时下达 `policy set` 拒办；②非法政令名/越界税率边界；③`abm_state.npz` 损坏或缺失时 Fail-Closed 报错不静默归零；④ABM 开启前后 `world.json + npz` 打包/解包与备份轮转对齐；⑤宣大军需极端饥荒下 NaN/Inf 零容忍检查（G3） |
| **4** | **阶段 0：J1 主线化 / J2 因果日志 / J9 离线补算** | M0/M1/M2（`index.json` 确定性于 M2 修） | `tools/j2_checks.py`、`tools/j9_checks.py`、`tests/t05-b2-catch-up.test.ts`、`tests/eventlog-seq.test.ts` | ①默认 `init` 启用 `bal`/开放/总会/17 人/10 商号；②`--legacy` / `--p4` 向后兼容起局；③`evlog` 全模块写入 `events/cur.jsonl` 与锚点传播；④超过 256 KiB 触发 `events/arch-*` 轮转归档；⑤`auto catchup --until --max-xun` 零叫醒批量补算 | ①`XCHAO_EVLOG_STRICT=1` 下残差非 0 立即失败；②`catchup` 零变化不增版本号、不写入 `world_state`；③传口谕/下旨含恶意换行与 JSON 控制字符不破坏 JSONL 行格式；④跨 `undo` 后作废日志步（`voided`）不可再被前因链引用；⑤M2 目标：`PYTHONHASHSEED=0/1/42` 下 `events/index.json` 原始字节 100% 一致 |
| **5** | **掣肘骰推广、皇上偏向与大法官裁定** | M4（未实现，须批改引擎） | 无（`SPEC.md §2.4` 规范阶段） | ①参数开启后按职务推广掣肘骰至所有被触及首长；②一次性偏向 `bias_mod=+3, bias_dang=+2` 正常生效；③命中 4 条客观乱命之一时精确剥夺偏向加成；④预览阶段大法官两向裁定（维持/推翻）；⑤推翻裁定准确记入 `judge_override_dang=+2` 与起居注 | ①每旬偏向超过 1 次时拒绝二次加成；②命中乱命时**仅**不给偏向加成而不拒办旨意本身；③参数开关关闭时与当前冻结制品逐字节一致；④非法裁定枚举值返回明确参数错误；⑤偏向+裁定+撤销回滚后 `dang` 与状态完全复原 |
| **6** | **角色关系与图谋（`rel`/`aim`）** | M2（并入 J5/J6，须批改引擎） | 无（`SPEC.md §2.20` 规范阶段） | ①带 `rel`/`aim` 存档开启关系非对称衰减；②协办关系加成正确作用于结算修正；③同党加成与 `aim` 阈值自动切换；④不同派系角色关系矩阵独立演化；⑤无 `rel`/`aim` 键存档保持兼容模式 | ①无 `rel`/`aim` 键时输出必须与旧制品**逐字节一致**；②关系值上下界钳位（防溢出/NaN）；③单方面关系变更不错误对称污染对方；④撤销后 `rel`/`aim` 与主世界同步回退；⑤损坏 `rel` 图（自环/悬空人物）Fail-Closed 拒办 |
| **7** | **稳定组织模型 `org_ext` 与权责改革（T04/T09/T10）** | M1（已上线基线）/ M3（T09/T10） | `tests/org-*.test.ts`（20+ 文件）、`tests/t04-*.test.ts` | ①`enable-org-ext` 生成 `u_`/`p_`/`c_`/`a_` 稳定 ID 与 `roster` 兼容投影；②`authorityMode` 在 `compat`/`strict` 间切换；③嘉靖初设职权预设 `jiajing-v1` 应用；④受控组织变更（新增/调岗/撤并）并同步写台账；⑤（M3）T09/T10 主/协/督三类角色权责匹配分别判定 | ①非法/缺 `org`、悬空引用或部门成环触发 `ChangeRejected` 零半写；②`strict` 模式下未授权单位下旨被 `orgWriteBlocked()` 拦截；③`org_ext` 撤销后兼容 `roster` 投影与台账同步回退；④并发 `expectedSaveVersion` 过期返回 409 冲突；⑤（M3）T10 权责表缺失或未定义角色权重 Fail-Closed |
| **8** | **治理工作流与传口谕/会议成旨（T07）** | M1（#174 候选清理 `p2/`）/ M3（T07 剩余节点） | `tests/t07-*.test.ts`、`tests/oral-decree-*.test.ts`、`tests/p2-drafter-*.test.ts` | ①单聊传口谕建立 `governance_workflow` 并走 `draft→awaiting_review→approved→执行`；②召见成谕（0014）多角色拟旨与修订缓冲；③简化会议成旨（0017）带指纹防重；④工作流执行关联 `executed_version`/`executed_ledger_key`；⑤（M3）完整 `awaiting_drafter` / 用印 / 传达节点流转 | ①空口谕/非法载荷 Fail-Closed 不建稿；②重复会议成旨按指纹返回 HTTP 409；③伪造/过期 `confirmationToken` 拒办执行；④已执行工作流被未知来源 `undo` 前置 409 拦截（`UndoExecutedWorkflowUnknownSource`）；⑤多终端并发审批同一工作流仅 1 次成功执行（真 PG 行锁） |
| **9** | **总会后宫主办、静态组织扩展与商号网页（Z6）** | M0/M1（已上线，待站主手机验收）/ M3 | `tests/org-cos-upgrade.test.ts`、`tests/org-ops-*.test.ts`、`tests/open-edict-zonghui-spend.test.ts` | ①`edict_org` 静态登记表 `zonghui` 驱动 `inject/bid/sell/lease/post`；②引擎试跑预览（零写盘零改版本号）；③批准后以 `kind:"admin"` 正式执行；④旧绑定存档开启商号时自动兼容升级；⑤口谕文本识别入股/撤资并入工作流 | ①禁止在 `edict_org` 传入 `load/rule/on/off` 非法原语；②空旬后总会操作在预览/批准层明确提示不可撤（不传 `--force`）；③试跑预览超 3 MB/413 友好降级；④非管理员角色尝试 `--force` 强撤被拒；⑤试跑与正式执行中间存档被他人推进，正式提交触发版本冲突 409 |
| **10** | **朝堂、宫府、单聊、会议、导演提示与立绘** | M1（核心）/ 阶段 1 后续规划（J8）/ M3（奏折收件箱/T08/主动联系） | `tests/chat*.test.ts`、`tests/meeting*.test.ts`、`tests/director-*.test.ts`、`tests/portrait*.test.ts` | ①朝堂国势/旬报/起居注与 SSE `/api/saves/:id/stream` 推送；②单聊悬浮窗、换装、人设编辑、四档内容尺度与异步导演提示；③多角色会议分轮发言、皇上随时插话与点名回应；④2:3 立绘上传/展示与 `duplicate` 历史字节保留；⑤（M3）朝堂奏折收件箱转办/开会/御批与 T08 因果面板 | ①心声与导演提示严禁泄漏进入会议纪要、意图识别或导出包；②单聊异常/AI 超时保留用户输入草稿不丢失；③导演提示部分唯一索引保证每会话至多 1 条 `unused`；④并发消息写库触发 `lease_until`/`generation_token` 防乱序覆盖；⑤（阶段 1 后续规划 J8）J8 落地前普通玩家入口严禁暴露 J2 原始因果日志 |
| **11** | **定时推进与懒补算（T05 + 0-6）** | M1（#174 候选修 `src/proxy.ts`）/ 站主批 b4 | `tests/t05-*.test.ts`、`tests/advance-*.test.ts` | ①`advance_mode`（`off`/`lazy`/`background`）持久化与切换；②`lazy` 模式对 `v1.4.1+` 绑定存档走 `auto catchup` 批量补算（上限 90 旬）；③`lazy` 模式对旧制品（`v1.2`–`v1.4`）自动回退逐槽 `tick`；④`GET /api/cron/tick` 带有效 `Bearer $CRON_SECRET` 批量推进 `background` 存档；⑤补算同事务写 `tick_run` 与收件重投 | ①**Proxy 门禁可达性**：生产态无 Cookie 但带有效 `Bearer $CRON_SECRET` 访问 `/api/cron/tick` **不得**被 307 重定向至 `/login`（PR #174 候选修复，待独立复验）；②错 Token/缺 `CRON_SECRET` 返回 401 Fail-Closed；③禁止由普通页面 `GET` 触发世界推进；④`ticks.jsonl` 晚于 `last_adv.date` 时不篡改引擎起点（PR #139 R3 回归）；⑤多调度并发触发同存档 `SlotConflictError` 精确互斥 |
| **12** | **LLM 网关、Fail-Closed 鉴权、密钥加密与健康探针** | M1（核心已实现；#174 候选修 `ci.yml`/helper 待复验） | `tests/crypto.test.ts`、`tests/secret-redaction.test.ts`、`tests/env-gate.test.ts`、`tests/health-*.test.ts` | ①8 个 `TASK_KEYS` 经 `runTask()` 按 DB `task_route→model→provider` 动态路由并记 `llm_usage`；②主 Provider 失败（含密文解不开）自动切换备用 Provider；③无 Key 降级（本地正则+表单+模板旬报）完整完成下旨；④`APP_SECRET` AES-256-GCM 静态加密与前端 `maskKey` 末四位脱敏；⑤`GET /api/health?engine=1&db=1` 真实往返探活 | ①生产环境缺 `APP_PASSWORD` 或 `APP_SECRET` 时 `src/proxy.ts` 整站 503 Fail-Closed；②跨 `user_id` 查询/修改他人存档返回 404/403 零越权；③`APP_SECRET` 变更后解密抛 `KeyDecryptError` 且不向前端泄漏原始错误/密文；④`redact` 拦截日志与报错中的 `sk-`/`AIza`/`Bearer`/`postgres://user:pass@`；⑤健康探针 `manifestOk=false` 时强制降级报错并仅返回脱敏错误编号 |
| **13** | **阶段 1 准备与传输：`J5-0` / `J5-P1` / `J5-T1` / `J5-P1-V2`** | M1 保持零冲突边界 / M2 前（#167 为设计草稿；#172 仅验隔离 `status` 候选；`state_delta_v2` 产品接入尚未交付） | `tools/golden/test_pure_auto.py`、`tests/stage1-pure-auto-web-guard.test.ts`、`tests/write-path-*.test.ts` | ①`pure_auto.py selftest` 与 `suite --profile baseline-v1.5` 隔离执行与报告落盘；②按需传输裁剪（排除 `portraits/`/`upgrades/`/`system/`/`events/arch-*` 及旧备份）；③`computeDirDelta`/`writeDirDelta` 按 SHA-256 增量写回与 10 份备份保留；④（待正式实施卡交付）`state_delta_v2` 分片续传处理 5 类超 3 MB 场景（`S3a2`/`S3b`/`S5`/`S8`/`S6d`）；⑤`epoch_hwm.json` 单调高水位跨物化 `undo` 防撞号 | ①`legacy_full_v1` / 单包超 `3,000,000 B`（未 gzip）严格返回 413 零半写；②未知协议版本 Fail-Closed 拒办；③`upserts ∩ deletes` 交集冲突立即中止写库；④`backups/world-*.j5state` 不与主快照 `*.json` 混淆（防 10 份撤销窗口腰斩）；⑤`pure_auto.py` 检测到仓库源码路径/符号链接逃逸/Phase 2 联网立即抛出安全拦截异常 |
| **14** | **阶段 1 引擎自治：`J5` / `J6-P` / `J6-E` / `J7`** | M2（逐卡请站主批准后串行实施） | `tools/abm_longrun.py`、`tools/cf_diff.py`（J3 仪器已就绪） | ①J5 角色身份绑定与有界记忆 `.j5state` 读写；②J6-P 浙江灾情触发稳定 `episode/J5SourceRef` → 引擎最小观察 → 次旬上奏/等待；③J6-E 真实 `actionId` 单阶段执行闭环；④J7 灾后分单位实际救济缺口唯一写入方联动；⑤3 种子 × 10 年（360 旬）与 50 年（1800 旬）纯自主运行 `stage1Qualified=true`（G1 民心 35–65、G2 守恒=0、G3 有限、G4 无刷屏、G5 零模型） | ①**无观察即未知**：未观察时禁止偷读 `world` 真值（物理变异验证）；②禁止借旧 `duty` 冒充 `J6-E` 服从闭环；③禁止对同一灾情重复扣除民心；④禁止以旧 `paid+grain` 混合量充当物理粮缺口；⑤J7 回执池满额失权 + `undo` 回退跨事务防重放校验 |
| **15** | **阶段 1 后续规划（`J8`）与阶段 2–5 长期演化（`J10`–`J14`）** | **阶段 1 后续规划（J8 专章试玩）**/ M3（J13/T08）/ M4（J10–J12, J14） | 无（`spec/纲领.md` 与 `SPEC.md §7.6` 规划中） | ①**J8（阶段 1 后续规划，标「大」）** 浙江灾情 → 地方奏报 → 查阅/专项调查信息不完全可见性闭环；②J13（合 T08）从 J2 因果日志 + J8 奏报生成可读叙事与仪表盘；③J10 L2 意图直连引擎实时状态；④J11（标「大」）一条鞭法试点与旧税制兼容双轨；⑤J12 生老病死继承交接与 J14 粗账区观测 | ①J8 隔离试玩阶段对普通玩家隐藏开发真值（仅站主可见，默认切换另卡）；②信息失真/延迟下不得出现前因链与事实源越权泄漏；③J11 一条鞭法开启/回退期间账本守恒残差为 0（G2）；④J12 角色死亡继承后 `org_ext` 稳定 ID 与 `j5_state` 无悬空引用；⑤每项大改遵循「同一时间只开一项」与 `engine_manifest.json` 树摘要 Fail-Closed |

### 2.3 Tier 3 跨功能成对组合场景矩阵（Pairwise Combinatorial，`>= 15` 组）

下表列出 **16 组**高风险跨功能成对组合场景（覆盖引擎、传输、并发、工作流、鉴权、版本与长跑边界），确保不遗漏两两耦合缝隙：

| 组合编号 | 覆盖 Feature 对 | 测试维度与核心断言 | 首次可测里程碑 |
|---|---|---|---|
| **PW-01** | F1（核心结算）× F2（总会/Z6） | 开放旨意 `spend.src=总会` 与传统太仓拨款混用同旬推进，验证总账与总会独立账本守恒且 `undo` 联动边界正确 | M1 |
| **PW-02** | F1（核心结算）× F13（传输裁剪） | 连续 15 步下旨使备份超 10 份并触发 `backups/` 轮转，核验 `computeDirDelta` 仅保留最新 10 份主 JSON 且非引擎路径零误删 | M1 |
| **PW-03** | F2（开放/商号）× F12（无 Key 降级） | 无可用 LLM Provider 时走本地正则 + 表单 + 模板旬报提交开放旨意与商号操作，断言 exit code 4 不阻断下旨闭环 | M1 |
| **PW-04** | F3（ABM）× F4（J2/J9） | 开 ABM + 6 类政令执行 90 旬 `auto catchup`，校验 `abm_state.npz` 与 10 份主备份严格配对、`evlog` 残差为 0 | M1 |
| **PW-05** | F4（J2 因果）× F13（`epoch_hwm`） | `j5` 物化产出引用 → 跨物化 `undo` 回退旧 `index.json` → 再次物化，校验 `epoch_hwm.json` 单调递增绝不撞号 | M2 |
| **PW-06** | F7（`org_ext`）× F8（T07 工作流） | 审批通过一份拟旨后立即执行 `org_ext` 机构改革使原承办单位变更/失效，断言执行器按 `approved_org_revision` 精确拦截防越权执行 | M1 |
| **PW-07** | F7（`org_ext strict`）× F11（懒补算） | `org_ext strict` 模式下触发 `lazy catchup`，校验 `orgWriteBlocked()` 允许内部系统补算写回并经 `redeliverEngineEvents()` 正确重投收件箱 | M1 |
| **PW-08** | F8（T07 执行）× F1（`undo` 溯源） | 经会议成旨执行旨意后发起连续两次 `undo`，验证 `ledger-backup:` 反查精确作废 `governance_workflow`；未知来源 `undo` 必遭 409 阻断 | M1 |
| **PW-09** | F9（总会经营）× F13（413/版本门禁） | 绑定旧制品 `v1.2`/`v1.3` 的存档执行「开启商号」自动兼容升级 vs 只读超出上限版本的存档遭 422 `READ_ONLY_VERSION_GATE` 拦截 | M1 |
| **PW-10** | F10（单聊/导演）× F8（召见成谕） | 单聊含「心声」与 `unused` 导演提示时发起召见成谕，校验成谕拟旨与会议纪要绝不混入导演提示或心声隐私文本 | M1 |
| **PW-11** | F10（大立绘归档）× F12（多租户隔离） | 归档 >3.5 MiB 触发 413 指针切换分片导入导出会话；用户 B 尝试读取/提交用户 A 的 `export_session`/`import_batch` 返回 404/403 | M1 |
| **PW-12** | F11（`/api/cron/tick`）× F12（`src/proxy.ts`） | 生产环境配置下无 Cookie 携带 `Bearer $CRON_SECRET` 经过 `proxy` 路由至 `/api/cron/tick`，断言直达处理且无密钥/错密钥 401、缺 `APP_PASSWORD` 503 | M1（PR #174 候选待独立复验） |
| **PW-13** | F12（AES-GCM 密文）× F12（主备切换+脱敏） | 主 Provider 密文用旧 `APP_SECRET` 加密导致解密失败，断言 `runTask()` 不中断而是无缝切备并记录脱敏报错（绝无密文/明文 Key 泄漏） | M1 |
| **PW-14** | F13（`state_delta_v2`）× F11（50 年补算） | 模拟 1800 旬大档与 260 KiB `cur.jsonl` 轮转 + 64 人满配额传输，验证 `state_delta_v2` 分片续传在真实 PG 事务边界下原子落库无半写 | M2 前（`state_delta_v2` 正式实施卡交付后） |
| **PW-15** | F14（J6-P/J7）× F3（ABM 救济） | 触发浙江灾情后同时演进 ABM 粮食市场与 J7 救济缺口单链，验证反事实三支分叉前因链各自独立且与物理粮缺口守恒 | M2 |
| **PW-16** | F15（J8 信息层）× F4（J2 因果日志） | 地方灾情先经 J8 奏报脱敏/延迟呈现给玩家，同时验证普通玩家 API 无法读取 J2 原始日志全量真值（仅站主开发模式可查） | 阶段 1 后续规划（J8 专章试玩） |

### 2.4 Tier 4 真实端到端应用负载场景（Real-World Application Scenarios，`>= 8` 项，本蓝图定义 `10` 项）

| 场景编号 | 场景名称 | 串联功能 | 负载特征与核心验收指标 | 目标里程碑 |
|---|---|---|---|---|
| **SC-01** | **十年/五十年纯自主王朝长跑压测** | F1, F2, F3, F4, F14 | 3 种子 × 360 旬（10 年）+ 1800 旬（50 年），Phase 2 零干预仅时间推进 | G1 四地区民心 35–65、G2 守恒残差 0、G3 零 NaN/Inf、G4 无 >=4 旬连刷、G5 零模型调用、跨 `PYTHONHASHSEED=0/1/42` 100% 逐字节一致 | M2（M0/M1 仅运行基线诊断留证） |
| **SC-02** | **开放旨意 + 总会注资 + 连环撤销回滚链** | F1, F2, F8, F9 | 开局启 `bal` → 开放旨意 `spend.src=总会` → 总会 `inject/invest` → `undo` 回滚并验证工作流作废与空旬提示 | 总账与总会账本守恒；`ledger-backup:` 精确匹配；空旬后总会不可撤提示准确且不偷传 `--force` | M1 |
| **SC-03** | **多轮会议 → 拟旨成谕 → `org_ext strict` 权限校核** | F7, F8, F10 | 创建会议 → 皇上发言点名 → 形成 `resolution_draft` → 转为工作流并分别在 `compat` / `strict` 模式下审批执行 | 重复成旨返回 409；`strict` 越权单位拒办；单聊导演提示与心声零泄漏进纪要 | M1（完整流转节点在 M3 扩展） |
| **SC-04** | **真实 PG 多连接并发修改与幂等重放** | F1, F8, F11, F12 | 本地隔离 PG15 上起多路并发请求：同 `Idempotency-Key` 重放、不同 Key 竞争同一 `saveId`、`expectedVersion` 过期、并发 `event_log` 写入与 `tick_run` 互斥 | `SELECT ... FOR UPDATE` 真实阻塞串行化；`save.version` 严格递增零丢失；`event_log.seq` 零撞键；幂等回放不重复调引擎 | M1 |
| **SC-05** | **超 3.5 MiB 大归档分片导入导出与只读版本门禁** | F9, F10, F12, F13 | 构造含多张立绘与 260 KiB+ 事件日志的 >3.5 MiB 归档，先触发 413 切分片导出，再分片导入至隔离存档；另加载超版本 `version_binding.json` 归档 | 导出走 `REPEATABLE READ` 快照一致；导入分片重组 SHA-256 100% 一致；不兼容存档返回 422 `READ_ONLY_VERSION_GATE` 但允许浏览与导出 | M1 |
| **SC-06** | **AI 网关密钥切换、主备容灾与双层脱敏审计** | F10, F12 | 配置主 Provider（故意错误/失效密文）+ 备用 Provider（本地 mock OpenAI-compatible 服务），覆盖全部 8 个 `TASK_KEYS` 与无 Key 极端场景 | 主失败无感知切备、`llm_usage` 准确记账；报错/日志/`export` 全程零 `sk-`/`Bearer`/`postgres://` 泄漏；无 Key 仍可完成下旨闭环 | M1 |
| **SC-07** | **跨版本制品（`v1.2`–`v1.5`）懒补算与定时调度分流** | F4, F11, F12 | 同库并存绑定 `v1.2`/`v1.4`（逐槽 `tick`）与 `v1.4.1`/`v1.5`（`auto catchup`）的存档，经 `src/proxy.ts` 调度 `/api/cron/tick` 与页面 `lazy` 补算 | `proxy` 放行合法 `CRON_SECRET` 请求；旧制品走逐槽、新制品走批量 `catchup`（上限 90 旬）；`last_adv.date` 不被回拨；无变化不增版本 | M1（`proxy` 放行随 PR #174 候选待复验） |
| **SC-08** | **灾后社会响应与 J6-P/J7 三支反事实前因闭环** | F3, F4, F14 | 固定种子触发浙江水旱蝗灾，分叉运行「不赈 / 赈粮 / 减税」三支至第 6 旬，联动 J6-P 观察/上奏与 J7 救济缺口单链 | `cf_diff.py` 定位精确分叉点；三支前因链无断链溯源至各自唯一 `cmd`；不偷读未观察真值；不重复扣民心 | M2 |
| **SC-09** | **`state_delta_v2` 超 3 MB 合法大载荷重试与原子提交** | F3, F4, F7, F13 | 针对原 `state_delta_v1` 超限的 5 类场景（`S3a2`/`S3b`/`S5`/`S8`/`S6d`）及断网/中途超时故障注入后续传重试 | 单片不超 3 MB 载荷限制；断连后携带同幂等键续传不重复扣费或产生半写；真 PG 回滚恢复 `0` 残留 | M2 前（`state_delta_v2` 产品接入尚未交付） |
| **SC-10** | **阶段 1 后续规划 J8 浙江灾情盲态推演与 T08 因果观测** | F4, F10, F15 | 在隔离试玩副本触发浙江灾情 → 地方差异化奏报 → 玩家查阅奏折收件箱与派员专项调查 → 站主开发模式对照 J2 因果真值 | 普通玩家视角零泄露 J2 原始因果日志；调查动作消耗预算并收敛观测误差；T08 仪表盘读图与 `evlog` 归档完全对齐 | 阶段 1 后续规划（J8 专章试玩） |

---

## 3. Coverage Thresholds & Quantitative Targets（量化覆盖指标与现有套件去重对齐）

### 3.1 E2E 最低定量指标（`N = 15` 项功能）
| 层级 | 计算口径 | 最低要求数量 | 本蓝图规划数量 | 阶段达成节点 |
|---|---|---:|---:|---|
| **Tier 1（主路径等价类）** | `N × 5 = 15 × 5` | **>= 75** | 75+ | M1（F1–F4, F7–F12 及 F13 既有限边界）、M2 前（F13 `state_delta_v2`）、M2（F6, F14）、阶段 1 后续规划（J8）、M3/M4（尾项） |
| **Tier 2（边界/逆向鲁棒）** | `N × 5 = 15 × 5` | **>= 75** | 75+ | 同上渐进解锁 |
| **Tier 3（跨功能成对组合）** | 关键高风险交互对 | **>= 15** | 16（`PW-01`–`PW-16`） | M1 解锁 11 项，M2 前（`state_delta_v2`）解锁 1 项，M2 解锁 2 项，阶段 1 后续规划解锁 1 项 |
| **Tier 4（真实端到端应用负载）** | 多功能串联端到端场景 | **>= 8** | 10（`SC-01`–`SC-10`） | M1 解锁 6 项，M2 前（`state_delta_v2`）解锁 1 项，M2 解锁 2 项，阶段 1 后续规划解锁 1 项 |
| **E2E 合计最低门槛** | `75 + 75 + 15 + 8` | **>= 173** | **>= 176** | 全阶段收口后 **100%** 可执行且零 SKIP |

### 3.2 与既有 172 个 Vitest 套件及 Python 工具的零重复映射
`xchao-sim` 当前已拥有极其厚实的单元测试、模块集成与引擎对拍层：
- **TypeScript 侧**：`tests/` 下 **172 个 `*.test.ts` 文件**（约 2081 处 `it`/`test` 声明，实测参数化展开 >2300 用例 + 1 处 `it.todo`）+ `scripts/` 下 **29 个文件**（27 个 `.ts` + `check-preview-db.{mjs,d.mts}`）。
- **Python 侧**：`tools/regress.py`（双模式字节对拍）、`tools/golden/gen.py`（20 种子 × 2 模式 = 40 例金标）、`tools/golden/text_diff.py`（401+ 例 TS⇄Python 文本差分，以脚本实测输出为准）、`tools/abm_longrun.py`（10/50 年 J3 长跑）、`tools/cf_diff.py`（反事实与前因链）、`tools/j2_*.py`、`tools/j9_checks.py`、`tools/golden/test_z6_cos.py`、`tools/golden/pure_auto.py`（+ `test_pure_auto.py`）、`tools/golden/t03-fixtures/`（26 底本矩阵）。

**严禁重复建设边界（Zero-Duplication Policy）**：
1. **底层纯函数/单路由参数校验** → 留在既有 `tests/*.test.ts`（如 `backup-rotation.test.ts`、`crypto.test.ts`、`t07-slice2-argv-strictness.test.ts`），**E2E 层不重写单函数单元测试**。
2. **指令级逐字节对拍与 401+ 例文本差分（以脚本实测输出为准）** → 复用 `tools/regress.py`、`tools/golden/gen.py` 与 `tools/golden/text_diff.py` 作为 Tier 1/Tier 2 的权威 Oracle 门禁，**不另外复制一套同义随机指令生成器**。
3. **新增 Tier 1–4 E2E 仅补齐端到端断层**：聚焦 **HTTP/Proxy → Auth/Tenant → DB Row-Lock/Migration → Engine Transport/Delta → Artifact Version Gate → AI Fallback/Redaction** 的跨层闭环（特别是当前 `tests/t05-cron-tick-route.test.ts` 绕过 `src/proxy.ts`、`tests/t07-legacy-route-protocol-idempotency.test.ts:249` 待补真 PG 双连接、`state_delta_v2` 超 3 MB 续传与 15 功能端到端场景）。

---

## 4. Test Architecture & Authoritative 4-Tier Local Verification Gates（测试架构与四级本地权威门禁）

遵循 `CLAUDE.md:67`（「合并验收以主理本地独立复验为准，不把 GitHub Actions / CI 作为合并前置」），将仓库既有全部执行器整合为四级**在新建隔离工作区运行、带 `set -eo pipefail`、真实摘要/退出码校验及精准清理**的本地门禁体系。**GitHub Actions 不作验收门槛。**

### 4.1 四级本地门禁总览与可直接执行命令

#### Gate Tier 1：零修改离线基线门禁（无需 `node_modules`、无需 DB，M0 及纯文档 PR 必跑）
适用时机：环境尚未 `npm ci`、纯规范/文档评审、或只读核验冻结规则文件完整性。

```bash
set -eo pipefail

# 1. 源仓库只读静态核查：已追踪文件（含 13 个冻结规则制品 Python 文件）零改动 + Git 提交邮箱合规（CLAUDE.md:71）
git diff --exit-code
git diff --cached --exit-code
git diff --exit-code -- sim.py auto.py shangci.py xiangbing.py qi.py zonghui.py \
  openedict.py opennorm.py socsim.py play.py evlog.py \
  api/org/authority_change.py api/org/dispatch.py
test "$(git config --get user.email)" = "43712342+brandyblacktea@users.noreply.github.com"

# 可选（未追踪文件白名单校验）：当 ALLOW_UNTRACKED 非空时过滤白名单；置空时严禁走 grep -Ev "" 导致漏检（Fail-Open）
ALLOW_UNTRACKED="${ALLOW_UNTRACKED:-}"
if [ -n "$ALLOW_UNTRACKED" ]; then
  UNEXPECTED_UNTRACKED=$(git ls-files --others --exclude-standard | grep -Ev "$ALLOW_UNTRACKED" || true)
else
  UNEXPECTED_UNTRACKED=$(git ls-files --others --exclude-standard)
fi
test -z "$UNEXPECTED_UNTRACKED"

# 2. 新建独立隔离工作区与本次日志目录（仅清理本次创建的 $TIER1_WS，严禁删源树或使用宽通配）
TIER1_WS=$(mktemp -d /tmp/xchao_tier1.XXXXXX)
TIER1_REPO="$TIER1_WS/repo"
TIER1_LOGS="$TIER1_WS/logs"
mkdir -p "$TIER1_REPO" "$TIER1_LOGS"
trap 'rm -rf "$TIER1_WS"' EXIT
git archive HEAD | tar -x -C "$TIER1_REPO"

# 3. 13 个冻结规则制品 Python 文件 & 5 个规则制品树摘要 Fail-Closed 校验（隔离副本内执行）
python3 -B - "$TIER1_REPO" <<'PY'
import os, sys
os.chdir(sys.argv[1])
sys.path.insert(0, sys.argv[1])
from api.engine import manifest as m
mf = m.load_manifest()
assert mf["currentArtifactId"] == "v1.5-j1-aa0f6fa", mf["currentArtifactId"]
for aid, art in mf["artifacts"].items():
    _, adir = m.resolve_artifact_dir(aid)
    ok, digest = m.verify_artifact_tree_digest(
        adir, art["pythonTreeDigest"], python_files=tuple(art["pythonFiles"].keys())
    )
    assert ok, f"{aid} failed: {digest}"
    print(f"PASS {aid}: {digest}")
PY

# 4. CI 分流边界离线单测（3/3 OK）
python3 -B -m unittest discover -s "$TIER1_REPO/tools/golden" -p ci_scope_test.py -v

# 5. 23 套外部底本套件真实摘要 + 退出码核查（单列 PASS / FAIL / SKIP；严禁 grep -q "SKIP" 判绿）
# 传 SUITE_STRICT_NO_SKIP=1（等价于 --fail-on-skip）时，有 SKIP 也视为失败退出
set +e
(cd "$TIER1_REPO" && python3 -B tools/golden/suite_runner.py) >"$TIER1_LOGS/suites.txt" 2>&1
SUITES_RC=$?
set -e
cat "$TIER1_LOGS/suites.txt"

python3 -B - "$SUITES_RC" "$TIER1_LOGS/suites.txt" "${SUITE_STRICT_NO_SKIP:-0}" <<'PY'
import re, sys
rc = int(sys.argv[1])
log_path = sys.argv[2]
strict = sys.argv[3] == "1"
text = open(log_path, encoding="utf-8", errors="replace").read()
matches = re.findall(r"^小结：PASS (\d+) / FAIL (\d+) / SKIP (\d+)（共 (\d+)）$", text, flags=re.M)
if len(matches) != 1:
    print(f"套件摘要检查失败：期望唯一摘要行，实际匹配 {len(matches)} 条（suite_runner rc={rc}）")
    sys.exit(1)
p, f, s, n = map(int, matches[0])
if p + f + s != n or n <= 0:
    print(f"套件计数异常：PASS={p} FAIL={f} SKIP={s} TOTAL={n}（rc={rc}）")
    sys.exit(1)
print(f"套件统计（分列）：PASS={p} / FAIL={f} / SKIP={s} / TOTAL={n}（suite_runner rc={rc}）")
if rc != 0 or f > 0:
    print("裁决：FAIL（存在失败套件或非零退出码）")
    sys.exit(1)
if s == 0 and p == n:
    print("裁决：FULL_PASS（零跳过全通过）")
    sys.exit(0)
if p == 0 and s == n:
    print(f"裁决：PARTIAL_SKIP（缺外部底本：PASS 0 / FAIL 0 / SKIP {s}，仅说明报告机制可用，外部 {n} 套件未验证）")
else:
    print(f"裁决：PARTIAL_SKIP（部分验证：PASS {p} / FAIL 0 / SKIP {s}，跳过套件不得计入通过）")
sys.exit(1 if strict else 0)
PY

# 6. 双模式核心规则对拍（仅写隔离副本内 $TIER1_REPO/_regress，随 $TIER1_WS 一并清理）
XCHAO_ALLOW_ANY_DIR=1 XCHAO_EVLOG_STRICT=1 python3 -B -u "$TIER1_REPO/tools/regress.py" --turns 120 --mode legacy --ignore-events | tee "$TIER1_LOGS/reg_legacy.txt"
grep -q "IDENTICAL" "$TIER1_LOGS/reg_legacy.txt"
XCHAO_ALLOW_ANY_DIR=1 XCHAO_EVLOG_STRICT=1 python3 -B -u "$TIER1_REPO/tools/regress.py" --turns 120 --mode bal --ignore-events | tee "$TIER1_LOGS/reg_bal.txt"
grep -q "IDENTICAL" "$TIER1_LOGS/reg_bal.txt"
```

**`suite_runner.py` 摘要与退出码裁决矩阵**（严禁以 `SKIP` 代 `PASS`）：

| 实测输出与退出码 | 裁决类别 | 门禁退出码（默认 / `--fail-on-skip`） | 口径要求 |
|---|---|---|---|
| `PASS N / FAIL 0 / SKIP 0（共 N）` 且 `rc=0` | `FULL_PASS`（全通过） | `0` / `0` | 外部与本地套件零跳过全通过，成立 |
| `PASS X / FAIL 0 / SKIP Y（共 N）`（`X>0, Y>0`）且 `rc=0` | `PARTIAL_SKIP`（部分验证） | `0` / `1` | 如实分列已通过与跳过项，未跑套件不得计入通过 |
| `PASS 0 / FAIL 0 / SKIP 23（共 23）` 且 `rc=0` | `PARTIAL_SKIP`（仅报告机制可用） | `0` / `1` | 缺外部底本；**仅说明报告机制可用**，不得称 23 套件已通过 |
| `FAIL > 0`、`rc != 0`、摘要缺失或计数异常 | `FAIL`（门禁失败） | `1` / `1` | 无论退出码是否被遮蔽，均判失败阻断 |

> 注：若在受限沙盒禁止写入 `/tmp`，将 `mktemp -d /tmp/xchao_tier1.XXXXXX` 替换为沙盒可写临时根下的独占目录，并在 `trap` 中只清理该本次创建目录。

---

#### Gate Tier 2：全量离线工程与金标门禁（隔离工作区 + `npm ci` + Python `3.12.x` + `numpy==2.3.3` + PGlite）
适用时机：M1 及后续所有代码 PR 的**最低本地硬门槛**（在新建隔离工作区与生产对齐 Python 3.12/NumPy 2.3.3 虚拟环境中运行，**清理只针对本次创建的目录与日志，绝不使用宽通配删除已有产物**）。

```bash
set -eo pipefail

TIER2_WS=$(mktemp -d /tmp/xchao_tier2.XXXXXX)
TIER2_REPO="$TIER2_WS/repo"
TIER2_LOGS="$TIER2_WS/logs"
mkdir -p "$TIER2_REPO" "$TIER2_LOGS"
trap 'rm -rf "$TIER2_WS"' EXIT

# 导出当前 HEAD 到全新隔离工作区并准备依赖（与源树产物完全隔离）
git archive HEAD | tar -x -C "$TIER2_REPO"
(
  cd "$TIER2_REPO"
  npm ci --ignore-scripts

  # 前置约定：已激活 Python 3.12.x + numpy==2.3.3（如隔离 venv）
  python3 -c 'import sys, numpy; assert sys.version_info[:2] == (3, 12) and numpy.__version__.startswith("2.3."), (sys.version, numpy.__version__)'

  # 1. TypeScript 严格类型检查与 Next 路由导出静态审计（替代缺失的 lint 与 Turbopack 盲区）
  npm run typecheck
  npm run check:routes | tee "$TIER2_LOGS/routes.log"
  if ! grep -q "违规 0 个" "$TIER2_LOGS/routes.log"; then echo "门禁失败：routes.log 存在路由违规" >&2; exit 1; fi

  # 2. 凭证泄漏零静默扫描（PR 级用 --no-history；发版前移除 --no-history 做全历史扫）
  npx tsx scripts/check-secrets.ts --no-history | tee "$TIER2_LOGS/secrets.log"
  if ! grep -q "干净" "$TIER2_LOGS/secrets.log"; then echo "门禁失败：secrets.log 存在泄漏或未完成扫描" >&2; exit 1; fi

  # 3. Vitest 全量单测/集成（注：未注入真 PG 前仅验证非真 PG 用例，真 PG 用例在 Tier 3 清零 skip）
  npm test

  # 4. Next.js 生产构建（仅使用占位 APP_SECRET，严禁填真实密钥）
  APP_SECRET=build-time-placeholder npm run build

  # 5. Python ⇄ TS 文本层 401+ 例差分（以脚本实测输出为准，必须全部一致，严禁 SKIP）
  python3 -B tools/golden/text_diff.py | tee "$TIER2_LOGS/textdiff.log"
  if ! grep -q "全部一致" "$TIER2_LOGS/textdiff.log"; then echo "门禁失败：textdiff.log 未全部一致" >&2; exit 1; fi

  # 6. 40 例金标生成与函数级对拍（20 种子 × legacy/bal × 120 旬；仅写 $TIER2_REPO/_golden，随 $TIER2_WS 清理）
  XCHAO_EVLOG_STRICT=1 python3 -B tools/golden/gen.py --gen --check --ignore-events --seeds 1-20 --turns 120 | tee "$TIER2_LOGS/golden.log"
  if ! grep -q "全部 IDENTICAL" "$TIER2_LOGS/golden.log"; then echo "门禁失败：golden.log 未全部 IDENTICAL" >&2; exit 1; fi

  # 7. PGlite 落盘层与文本层验收脚本（允许未配 ENGINE_BASE_URL/--llm 的既定 SKIP，禁止任何 FAIL；显式失败出口防 ! grep / && 漏判）
  PGLITE_DIR="$TIER2_WS/pglite-w1" npm run db:local
  PGLITE_DIR="$TIER2_WS/pglite-w1" npx tsx scripts/acceptance-w1.ts | tee "$TIER2_LOGS/w1.log"
  if ! grep -qE "^PASS " "$TIER2_LOGS/w1.log"; then echo "门禁失败：w1.log 缺少 PASS 正向证据" >&2; exit 1; fi
  if grep -qE "^FAIL " "$TIER2_LOGS/w1.log"; then echo "门禁失败：w1.log 命中 FAIL" >&2; exit 1; fi
  if ! grep -qE "^[1-9][0-9]*/[1-9][0-9]* 通过$" "$TIER2_LOGS/w1.log"; then echo "门禁失败：w1.log 缺少通过汇总" >&2; exit 1; fi

  PGLITE_DIR="$TIER2_WS/pglite-w3" npm run db:local --silent >/dev/null
  PGLITE_DIR="$TIER2_WS/pglite-w3" APP_SECRET=build-time-placeholder npx tsx scripts/acceptance-w3.ts | tee "$TIER2_LOGS/w3.log"
  if ! grep -qE "^PASS " "$TIER2_LOGS/w3.log"; then echo "门禁失败：w3.log 缺少 PASS 正向证据" >&2; exit 1; fi
  if grep -qE "^FAIL " "$TIER2_LOGS/w3.log"; then echo "门禁失败：w3.log 命中 FAIL" >&2; exit 1; fi
  if ! grep -qE "^[1-9][0-9]*/[1-9][0-9]* 通过$" "$TIER2_LOGS/w3.log"; then echo "门禁失败：w3.log 缺少通过汇总" >&2; exit 1; fi

  # 8. 阶段 1 纯自主工具与 ABM/因果自检
  python3 -B -m unittest discover -s tools/golden -p "test_pure_auto.py" -v
  python3 -B tools/golden/test_z6_cos.py
  python3 -B tools/j2_checks.py
  python3 -B tools/j9_checks.py
  XCHAO_EVLOG_STRICT=1 python3 -B -u tools/cf_diff.py
)
```

---

#### Gate Tier 3：本地隔离 PostgreSQL 15 真实并发与零跳过门禁
适用时机：凡涉及 `drizzle/` 迁移、`src/db/schema.ts`、`src/engine-client/*`、`src/lib/undo/`、`src/lib/workflow/`、`src/lib/cron/`、`src/proxy.ts` 或阶段 1/E2E 持久化的任务。**严禁以单连接 PGlite 替代真 PG 行锁验收。**

```bash
set -eo pipefail

# 1. 在支持 chmod 的本地文件系统（如 /tmp）创建一次性隔离 PG15 目录，分离 data/ 与 Unix socket/日志目录
PG_BASE_DIR=$(mktemp -d /tmp/xchao_pg15.XXXXXX)
PG_DATA_DIR="$PG_BASE_DIR/data"
PG_LOG_DIR="$PG_BASE_DIR/logs"
mkdir -p "$PG_DATA_DIR" "$PG_LOG_DIR"

/usr/lib/postgresql/15/bin/initdb -D "$PG_DATA_DIR" -U xchao --auth=trust >/dev/null
/usr/lib/postgresql/15/bin/pg_ctl -D "$PG_DATA_DIR" -o "-p 55432 -k $PG_BASE_DIR" -l "$PG_LOG_DIR/pg.log" start
trap '/usr/lib/postgresql/15/bin/pg_ctl -D "$PG_DATA_DIR" stop -m immediate >/dev/null 2>&1 || true; rm -rf "$PG_BASE_DIR"' EXIT

/usr/lib/postgresql/15/bin/createdb -h 127.0.0.1 -p 55432 -U xchao xchao_test
export DATABASE_URL="postgres://xchao@127.0.0.1:55432/xchao_test"
export TEST_DATABASE_URL="$DATABASE_URL"

# 2. 执行全量 Drizzle 迁移（0000..0018+）并自动种入默认用户
# 注：仅在 db:migrate 命令级注入 DATABASE_URL_UNPOOLED，不导出至全局，以免遮蔽 tests/db-migrate-0016.test.ts 对不可达 DATABASE_URL 的子进程负例测试
DATABASE_URL_UNPOOLED="$DATABASE_URL" npm run db:migrate

# 3. 真 PG 并发与行锁压测脚本（全量 0018+ 适配；零 DROP SCHEMA；必须 0 FAIL、0 SKIP 且 N/N 全项通过）
npx tsx scripts/check-postgres-concurrency.ts | tee "$PG_LOG_DIR/pgconc.log"
if ! grep -qE "^PASS " "$PG_LOG_DIR/pgconc.log"; then echo "门禁失败：pgconc.log 缺少 PASS 正向证据" >&2; exit 1; fi
if grep -qE "^(FAIL|SKIP)" "$PG_LOG_DIR/pgconc.log"; then echo "门禁失败：pgconc.log 命中 FAIL 或禁止 SKIP" >&2; exit 1; fi
if ! grep -qE "^([1-9][0-9]*)/\1 通过$" "$PG_LOG_DIR/pgconc.log"; then echo "门禁失败：pgconc.log 非 N/N 全项通过或缺少汇总" >&2; exit 1; fi

# 4. 适配 0018+ 基线的专项真 PG 并发与原子提交脚本（均不执行 DROP SCHEMA；同样 0 FAIL、0 SKIP）
npx tsx scripts/check-t01-postgres.ts | tee "$PG_LOG_DIR/t01pg.log"
if ! grep -qE "^PASS " "$PG_LOG_DIR/t01pg.log"; then echo "门禁失败：t01pg.log 缺少 PASS 正向证据" >&2; exit 1; fi
if grep -qE "^(FAIL|SKIP)" "$PG_LOG_DIR/t01pg.log"; then echo "门禁失败：t01pg.log 命中 FAIL 或禁止 SKIP" >&2; exit 1; fi
if ! grep -qE "^([1-9][0-9]*)/\1 通过$" "$PG_LOG_DIR/t01pg.log"; then echo "门禁失败：t01pg.log 非 N/N 全项通过或缺少汇总" >&2; exit 1; fi

npx tsx scripts/check-t07-postgres-concurrency.ts | tee "$PG_LOG_DIR/t07pg.log"
if ! grep -qE "^PASS " "$PG_LOG_DIR/t07pg.log"; then echo "门禁失败：t07pg.log 缺少 PASS 正向证据" >&2; exit 1; fi
if grep -qE "^(FAIL|SKIP)" "$PG_LOG_DIR/t07pg.log"; then echo "门禁失败：t07pg.log 命中 FAIL 或禁止 SKIP" >&2; exit 1; fi
if ! grep -qE "^([1-9][0-9]*)/\1 通过$" "$PG_LOG_DIR/t07pg.log"; then echo "门禁失败：t07pg.log 非 N/N 全项通过或缺少汇总" >&2; exit 1; fi

# xchao_test 库名不含 director/a9/t07，显式传 DIRECTOR_PG_ALLOW=1 放行安全闸（该脚本不 DROP SCHEMA）
DIRECTOR_PG_ALLOW=1 npx tsx scripts/check-director-postgres-concurrency.ts | tee "$PG_LOG_DIR/directorpg.log"
if ! grep -qE "^PASS " "$PG_LOG_DIR/directorpg.log"; then echo "门禁失败：directorpg.log 缺少 PASS 正向证据" >&2; exit 1; fi
if grep -qE "^(FAIL|SKIP)" "$PG_LOG_DIR/directorpg.log"; then echo "门禁失败：directorpg.log 命中 FAIL 或禁止 SKIP" >&2; exit 1; fi
if ! grep -qE "^([1-9][0-9]*)/\1 通过$" "$PG_LOG_DIR/directorpg.log"; then echo "门禁失败：directorpg.log 非 N/N 全项通过或缺少汇总" >&2; exit 1; fi

npx tsx scripts/check-import-commit-pg.ts | tee "$PG_LOG_DIR/importpg.log"
if ! grep -qE "^PASS R17-4 真实 PG 一次性提交检查$" "$PG_LOG_DIR/importpg.log"; then echo "门禁失败：importpg.log 缺少 R17-4 PASS 摘要" >&2; exit 1; fi
if grep -qE "^(FAIL|SKIP)" "$PG_LOG_DIR/importpg.log"; then echo "门禁失败：importpg.log 命中 FAIL 或禁止 SKIP" >&2; exit 1; fi

# 5. 运行 14 个目标真 PG Vitest 测试文件并核查 0 skipped + 正向 passed 断言（显式失败出口）
# 注：14 个文件共享同一真 PG 实例与 7 组固定测试 UUID（如 00000000-0000-0000-0000-000000000001）且执行全表 DELETE FROM save，
# 必须加 --fileParallelism=false 串行跑文件，防止跨文件并发互删测试存档行。
npx vitest run --fileParallelism=false --reporter=verbose \
  tests/stage1-pure-auto-web-guard.test.ts \
  tests/t05-b2-catch-up.test.ts \
  tests/t05-cron-tick-route.test.ts \
  tests/t04-slice2-org-undo.test.ts \
  tests/advance-mode-persistence.test.ts \
  tests/db-migrate-0016.test.ts \
  tests/meeting-decree.test.ts \
  tests/meeting-player-speech.test.ts \
  tests/open-edict-actor.test.ts \
  tests/open-edict-proposal.test.ts \
  tests/org-cos-upgrade.test.ts \
  tests/org-ops-workflow.test.ts \
  tests/trial-run-transport.test.ts \
  tests/workflow-read.test.ts | tee "$PG_LOG_DIR/vitest_pg.log"
if grep -qiE "\b(skipped|failed)\b" "$PG_LOG_DIR/vitest_pg.log"; then echo "门禁失败：vitest_pg.log 命中禁止 skipped 或 failed" >&2; exit 1; fi
if ! grep -qE "[1-9][0-9]* passed" "$PG_LOG_DIR/vitest_pg.log"; then echo "门禁失败：vitest_pg.log 缺少 passed 正向证据" >&2; exit 1; fi
```

> **说明 1（PR #174 P2 遗留清理 8 文件核对表与迁入测试实测摘要）**：
> PR #174（`feat/m1-env-gates-hardening` → `fix/m1-174-acceptance`，**待主理独立复验**）清理了 `src/lib/workflow/p2/` 等 8 个已退役文件，并将其中尚有现行保护对象的 6 条有效断言迁入 `tests/meeting-decree.test.ts` 与 `tests/migration-chain.test.ts`；`src/lib/workflow/p2-drafter-core/` 及其 2 份需 `T07_P2_A2_DRAFTER_PG=1` 的测试（`tests/p2-drafter-core-pg*.test.ts`）因耦合 `src/db/schema.ts` 且含 T07 拟旨核心原语而保守保留，单独列账，不混入上述 14 个常规真 PG 文件清单。
>
> | # | 已删文件 | 原用途 | `master@e647752` 现行引用 / 历史用途 | 被删行为去向与现行覆盖断言（或无需迁移依据） |
> |---|---|---|---|---|
> | 1 | `src/lib/workflow/p2/legacy-root-conflicts.ts` | `0015` 时期 `workflow_source_root` 冲突检测与状态派生（R18–R34 纯函数：`detectLegacyGroupConflict` / `deriveLegacyCurrentWorkflowId` / `deriveLegacyRootState` 等） | 仅被已删的 `source-root-backfill.ts` 与 `tests/t07-p2-core.test.ts` 引用；`drizzle/0016_drop_p2_triggers.sql` 删触发器且 `0017` 改用单行模型后已无运行时调用 | 专为 `workflow_source_root` 回填状态机服务，随 `0016` 废止失去可达路径；现行修订链/驳回继承/执行版本约束由 `tests/t07-slice1-workflow-draft.test.ts`、`tests/t07-slice3-summon.test.ts` 与 `tests/db-migrate-0016.test.ts` 覆盖，**无迁移必要** |
> | 2 | `src/lib/workflow/p2/oral-row-map.ts` | 将裸 `postgres` 查询行映射为回填类型并校验 `created_at`（`parseOralWorkflowCreatedAt` / `mapRawOralWorkflowRow`） | 仅被已删的 `scripts/reconcile-t07-p2-source-roots.ts` 与 `tests/t07-p2-oral-row-map.test.ts` 引用 | 现行全部工作流经 `src/db/schema.ts` Drizzle schema 直接映射，不再使用裸 SQL 对账脚本；由 `tests/t07-slice1-workflow-draft.test.ts`、`tests/t07-slice3-summon.test.ts`、`tests/meeting-decree.test.ts` 覆盖，**无迁移必要** |
> | 3 | `src/lib/workflow/p2/source-root-backfill.ts` | `0015` 迁移期间生成来源根回填与增量计划（`planOralSourceRootBackfill` / `planOralSourceRootBackfillIncremental` / 成员签名等） | 仅被已删 `oral-row-map.ts`、对账脚本与 `t07-p2-source-root-backfill.test.ts` 引用；`scripts/db-migrate.ts` 已在 `0016` 移除回填 | 现行系统严禁迁移期回填 `workflow_source_root`，由 `tests/db-migrate-0016.test.ts`（源码契约 + 真 PG 零新增根）反向锁定；其余旧回填计划函数随 `0016` 淘汰，**无迁移必要** |
> | 4 | `scripts/reconcile-t07-p2-source-roots.ts` | `0015` 触发器期 `advisory lock(150015) + xmin CAS` 对账修复 CLI | `package.json`、`.github/workflows/ci.yml`、`src/`、`tests/` **均零引用**；`0016` 后 `workflow_source_root` 仅作只读留档表 | 一次性迁移对账 CLI 已无现行写入来源，由 `tests/db-migrate-0016.test.ts` 锁定 `db:migrate` 不再写入来源根，**无需补回** |
> | 5 | `scripts/t07-pg-controlled-barrier.ts` | 真 PG 双连接受控屏障辅助模块（`startHolder` / `waitUntilBlockedBy` / `probe`） | 全仓**零 import / 零调用** | 同源受控屏障原语已内联服役于 `scripts/check-t07-postgres-concurrency.ts:270-335`，会议真 PG 多连接并发由 `tests/meeting-decree.test.ts:718-775` 直接覆盖，**无迁移必要** |
> | 6 | `tests/t07-p2-core.test.ts` | L1–764 测 `legacy-root-conflicts.ts`（26 条 R18–R34 用例）；L765–825 测 `/api/saves/[id]/meetings/[meetingId]/resolutions/[resolutionId]/decree` 门禁（3 条） | 前 764 行仅测死代码；后 3 条覆盖现行生产会议成旨路由 | **后 3 条（401/400/404 门禁）已迁入 `tests/meeting-decree.test.ts:955-1021`**；前 26 条测已废 R18–R34 来源根冻结状态机，现行工作流修订/并发由 `t07-slice1-workflow-draft.test.ts`、`t07-slice3-summon.test.ts` 与 `meeting-decree.test.ts` 覆盖，前段无迁移必要 |
> | 7 | `tests/t07-p2-oral-row-map.test.ts` | 3 条单测（ISO 时间解析、无效时间 fail-closed、`mapRawOralWorkflowRow`） | 仅测已删 `oral-row-map.ts`，无现行生产或脚本调用 | 现行 Drizzle schema 映射由 `tests/t07-slice1-workflow-draft.test.ts` 与 `tests/meeting-decree.test.ts` 覆盖，**无迁移必要** |
> | 8 | `tests/t07-p2-source-root-backfill.test.ts` | L1–131 测 `source-root-backfill.ts`（9 条回填计划用例）；L133–163 测 `drizzle/0015_down.sql`（3 条） | 前 131 行仅测死代码；后 3 条约束 `0015_down.sql` legacy 索引与 0015 对象清理 | **后 3 条 `0015_down.sql` 契约已迁入 `tests/migration-chain.test.ts:157-184`**；前 9 条回填计划随 `0016` 停止回填而作废（由 `tests/db-migrate-0016.test.ts` 反向约束），前段无迁移必要 |
>
> **迁入测试隔离复跑原始摘要**（命令：`npx vitest run --reporter=verbose tests/meeting-decree.test.ts tests/migration-chain.test.ts`）：
> - **隔离 PGlite（无 `DATABASE_URL`）**：`Test Files  2 passed (2)`｜`Tests  24 passed | 2 skipped (26)`｜退出码 `0`（其中 `meeting-decree.test.ts` 17 项过 15、条件跳过 2 条真 PG 并发；`migration-chain.test.ts` 9 项全过，含 3 条 `0015_down.sql` 契约）。
> - **隔离 PG15 真库（`127.0.0.1:55432`）**：`Test Files  2 passed (2)`｜`Tests  26 passed (26)`（**`0 skipped`**，耗时 `27.44s`）｜退出码 `0`（含 `/decree` 401/400/404 门禁、10 连接真 PG 并发、与 `0015_down.sql` 契约全部实测通过）。
>
> **说明 2（历史 0014 一次性迁移演练脚本 — 不纳入常规 Tier 3）**：
> `scripts/check-t07-migration.ts`、`scripts/check-t07-summon-migration.ts` 与 `scripts/check-director-migration.ts` 为 **历史 0014 阶段的一次性迁移演练脚本**，存在三项与常规 `0018+` 单库门禁不兼容的特征：
> 1. 均在开跑前执行 `DROP SCHEMA drizzle CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;` 且不调用 `seedDefaultUser()`，会摧毁 `npm run db:migrate` 建立的基线表与默认用户种子；
> 2. 均校验库名关键字（或 `T07_MIGRATION_DB=1` / `T07_SUMMON_MIGRATION_DB=1` / `DIRECTOR_MIGRATION_DB=1`）；
> 3. 均硬编码断言迁移总数为 `15`（`check-t07-migration.ts:358`、`check-t07-summon-migration.ts:110,201,214`、`check-director-migration.ts:158,233,247`），而当前 `drizzle/meta/_journal.json` 已含 **19** 条迁移（`0000`–`0018`），因此直接运行会确定性失败。
> 若未来 M1/M2 需要复测此类升级迁移演练，必须先将其改造为动态读取 `_journal.json` 条数，并在**独立一次性数据库**（如 `xchao_t07_mig`、`xchao_director_mig`）中运行，严禁与 `xchao_test` 常规并发/Vitest 门禁混跑。

---

#### Gate Tier 4：仅站主本人或显式批准门禁（Owner-Only / Owner-Approved Gates）
| 门禁项 | 触发条件 | 权威要求与禁止代理边界 |
|---|---|---|
| **站主口令后实机验收**（`SPEC.md §5.8`） | 任何面向玩家 UI/交互上线前（含「开启商号」「总会注资预览」「J8 隔离试玩」） | **只能由站主本人登录操作**，任何 Agent 严禁代跑或签署通过 |
| **13 个规则制品 Python 文件修改** | M2（J5/J6-P/J6-E/J7/`evlog`）、阶段 1 后续规划（J8）、M4（J10–J14） | 开工前必须获得**站主明确批准**，大项（J6/J8/J11）额外过 `spec/纲领.md §13` 关口核对 |
| **合并 `master` 与生产部署/探活** | PR 经独立审阅波全票放行后 | **由审阅/主理依授权合并，实现方严禁推 `master`**；部署后必跑 `GET /api/health?engine=1` 真实往返探活，且 `xchao-engine` 被 Vercel 标 `CANCELED` 不得算作部署成功 |
| **23 模块外部底本全量套件** | 产品方提供 `XCHAO_TEST_BASE` 与 `XCHAO_TEST_BASE_R1` 只读副本后 | 执行 `python3 -B tools/golden/suite_runner.py --include-slow --fail-on-skip` 并按摘要与退出码核查 |
| **真模型红队套件 & `vercel.json` 定时** | 站主批准启用真模型测试或 `T05 b4` 定时计划 | `z4_redteam` / `o3_test` / `o4_redteam`（需真 Key）及 `vercel.json` `crons` 配置 |

---

### 4.2 未来 E2E 测试目录结构、命名规范与沙盒清理规则

1. **目录与文件命名（适配现有 `vitest.config.ts` 与 `CLAUDE.md:39`）**：
   - `vitest.config.ts` 已配置 `include: ["tests/**/*.test.ts"]`，无需改写主配置即可自动纳入子目录。
   - **Web / DB / 全栈 E2E 测试**：放置于 `tests/e2e/` 下，命名格式为 `tests/e2e/f<功能号>-<主题>.e2e.test.ts`（例如 `tests/e2e/f11-proxy-cron-tick.e2e.test.ts`、`tests/e2e/pw14-state-delta-v2-pg.e2e.test.ts`、`tests/e2e/sc04-pg-concurrency.e2e.test.ts`）。
   - **纯 Python 引擎 / 跨版本 E2E 场景**：放置于 `tools/golden/e2e/` 下（遵循 `CLAUDE.md:28` 新代码只进 `api/` `src/` `tools/golden/` `drizzle/`），命名格式为 `tools/golden/e2e_<主题>.py`，统一经由 Python `unittest` 或专属 runner 调用。
   - **严格禁止**：严禁在 `.agents/teamwork/`、`/workspace/xchao-sim/` 或 13 个冻结 Python 文件所在位置放置任何测试代码或测试数据。
2. **中文命名强制规范（`CLAUDE.md:39`）**：
   - 所有 `describe(...)`、`it(...)` / `test(...)` 用例名称、Python `def test_*` 的 docstring 与失败断言提示**一律使用中文**（仅标识符、HTTP 方法、表名/列名/API 路径/环境变量保留英文）。
   - 示例：`it("当生产环境缺失 APP_PASSWORD 时 proxy 应返回 503 并拒绝放行受保护路由", ...)`。
3. **自包含与沙盒清理规则**：
   - 单个 E2E 用例必须独立创建自己的隔离存档 / 沙盒目录 / 临时 PG 表行（带随机测试前缀），不依赖前一用例的执行顺序或残留状态。
   - Python 对拍与金标跑批优先在新建隔离工作区（`mktemp -d`）内执行，`finally` / `trap` **仅清理本次创建的目录与日志**，严禁对源树原有产物使用宽通配清理。
   - **绝不保留带真实凭据或生产数据的 fixture**：任何 fixture 仅使用合成占位值（如 `sk-xxxxxxxxxxxxxxxx` 或随机生成 UUID）。

---

## 5. Rule-Artifact Stratified Regression & Tier 5 Adversarial Hardening Protocol（分层回归与 Tier 5 白盒对抗加固协议）

### 5.1 规则制品分层回归硬门槛（`CLAUDE.md:74-80`）

| PR 类型 | 必过验证标准 | 退回 / 否决条件 |
|---|---|---|
| **不改引擎的 PR**（13 个冻结 Python 文件 SHA-256 13/13 零变更） | ① `tools/regress.py` 两模式（`legacy` + `bal`，带 `--ignore-events` 与 `XCHAO_EVLOG_STRICT=1`）输出 `IDENTICAL`；② 现行制品 `v1.5-j1-aa0f6fa` 金标 40 例（`gen.py --gen --check`）逐字节全绿；③ `text_diff.py` 401+ 例（以脚本实测输出为准）`全部一致`；④ Gate Tier 2/3 全部适用门禁全绿 | 出现任何未经批准的 13 文件 diff、缺对照结果、或以 PGlite 冒充真 PG 并发验证 → **直接退回** |
| **获站主批准的改引擎 PR**（如 M2 的 J5/J6-P/J6-E/J7、阶段 1 后续规划 J8、M4 的 J10–J14） | ① **旧冻结制品守恒**：`engine/artifacts/*` 全部历史冻结制品用各自金标复跑**逐字节不变**（`gen.py --check --engine-dir engine/artifacts/<id>`）；② **新制品建档**：发版冻结上一代制品，更新 `engine_manifest.json` 全部 SHA-256 与 `pythonTreeDigest`，重新生成新 40 例金标并明文列举「有意改变的行为 vs 必须不变的守恒与可复现行为」；③ **兼容声明红线**：仅当「无新数据时与旧制品逐字节一致」严格成立时，方可在清单中声明 `compatibleFrom`；④ **纲领第十节量化验收**：必附 `abm_longrun.py --j3 --years 10`（及 50 年）与 `cf_diff.py` 全部 PASS 报告。**绝不因新规则改变了行为而取消或降低门槛** | 擅自删改 `compatibleFrom` 判断标准、只看 `stage1Qualified` 不验旧制品金标、或未经逐卡站主批准即改 13 文件 → **无条件退回** |

### 5.2 Tier 5 白盒对抗加固协议（Challenger-Initiated Adversarial Hardening）
吸取 `CLAUDE.md:88-100` 三期审阅教训（「代码本身是对的，坏的是那道本该拦住问题的闸」），每个里程碑独立验证波的 Challenger 必须在**隔离临时副本目录（`mktemp -d` 或受控沙盒，绝不污染源树，报告前清理）**执行以下**门禁变异探针（“验闸本身”）**：

1. **树摘要 Fail-Closed 探针**：在隔离副本中篡改任一规则制品 Python 文件 1 字节（如 `sim.py` 或 `api/org/authority_change.py` 末尾加空格），调用 `api.engine.manifest.verify_artifact_tree_digest` 与 `api.engine.index.run`，断言返回 `ok=False` 并拒绝执行（不可静默放行）。
2. **`src/proxy.ts` 鉴权与路径可达性探针**：
   - 验证 `isProduction()=true` 且缺失 `APP_PASSWORD` 或 `APP_SECRET` 时整站 503 Fail-Closed；
   - 验证 `/api/cron/tick` 经由 `proxy(request)` 入口的真实行为（`master@e647752` 上被 307 拦截；PR #174 候选修复后带有效 `Bearer $CRON_SECRET` 可达路由层，而普通受保护页面仍被 307 拦至 `/login`）。
3. **Shell 管道 `pipefail` 与正向断言探针**：构造一条「前段命令以非零退出但输出包含干扰词、管道接 `| tee`」的模拟命令，验证 Gate Tier 1/2 所声明的 `set -eo pipefail` + 正向断言脚本必定以非零退出码拦截，杜绝假绿。
4. **物理逻辑变异回归探针（复用仓库已有变异工具）**：
   - `tools/j2_revision_mutations.py`（8 项 J2 独立副本物理变异，验证全部检查脚本能精确抓出因果日志缺口）；
   - `tools/j9_checks.py`（变异 1/2 验证补算一致性闸门）；
   - `tools/cf_diff.py --mutate-truncate-cause`（截断前因链验证反事实校验必红）；
   - `tools/golden/test_z6_cos.py`（6 项真实源文件临时变异验证 Z6 校验必红）；
   - `tools/golden/pure_auto.py`（M2 阶段验证「未观察偷读真值」「重复扣民心」「伪装服从闭环」三类行为变异必红）。
5. **凭证扫雷防豁免绕过探针**：验证 `scripts/check-secrets.ts` 在同一行出现 `example` + 真实形态 `sk-...` 时绝不整行豁免（仅豁免占位符自身），且超限/不可读文件记为 `incomplete` 并以 exit code 1 退出。

---

## 6. Coordination & `TEST_READY.md` Contract（协同交付与 `TEST_READY.md` 发布契约）

1. **M0 阶段交付定位**：本文件（`TEST_INFRA.md`）是 M0 阶段发布的**不透明盒 E2E 测试架构蓝图与门禁契约**；M0 阶段遵循「零源码改动、零新增测试代码」红线，**禁止提前创建 `TEST_READY.md`**。当前实时派工仍以 `spec/派单板.md` 为准。
2. **`TEST_READY.md` 触发条件**：仅当以下条件全部满足后，方可由协调者（Orchestrator）或汇总验收责任人发布 `/home/antigravity/brandyblacktea/xchao-sim/TEST_READY.md`：
   - **M1 + 传输前置收口点（首版可发布阶段基线）**：本地 Git 引用对齐 + `npm ci` + Py3.12/NumPy2.3.3 + 本地 PG15 就绪；PR #174 候选（含 `src/proxy.ts` 放行 `/api/cron/tick`、`ci.yml` 与 `ops.py` 等）经主理独立复验并合并；`state_delta_v2` 正式产品接入落地（当前 #167 仅为协议草稿、#172 仅验隔离只读 `status` 候选）；已解锁的功能（F1–F4, F7–F13 对应已实现部分）全部 Tier 1–4 E2E 测试入库 `tests/e2e/` 与 `tools/golden/e2e/` 并在 Gate Tier 2 + Tier 3 **100% 实跑通过（0 失败、目标真 PG 用例 0 跳过）**。
   - **M2 / 阶段 1 后续规划（J8）/ M3 / M4 增量更新**：每完成一个里程碑，将对应新解锁的 E2E 用例（M2：J5/J6-P/J6-E/J7 与 10/50 年纯自主 `SC-01`/`SC-08`；阶段 1 后续规划：J8 专章隔离试玩与 `SC-10`；M3：T08/奏折收件箱；M4：J10–J14 与 §2.4）纳入套件并复跑全部 Tier 1–4 门禁及 Tier 5 变异探针全绿后，再滚动更新 `TEST_READY.md`。
3. **`TEST_READY.md` 必备内容契约**：发布时必须包含：① 可执行 E2E 用例清单与 15 功能覆盖率对账表；② 实际执行的完整命令、时间戳、环境变量形态（不含真实密钥）；③ Vitest / Python / 真 PG / 40 例金标 / 变异探针与 23 外部套件的精确量化统计（`PASS / FAIL / SKIP` 分列，严禁合并统计）；④ 独立审阅波（Reviewer + Challenger + Forensic Auditor）签署状态；⑤ 仍需站主本人完成的 Tier 4 事项清单（明确标记「待站主确认/请站主执行」）。
