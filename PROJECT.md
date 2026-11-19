# Project: xchao-sim（X朝国家治理与历史模拟）

> **文档角色**：Project Orchestrator 维护的全局架构、功能盘点、开发现状、阶段计划、验收标准与多 Agent 分级协作单一索引文档。
> **治理优先级**：**站主 > `spec/纲领.md`（V1.2.2）> `spec/SPEC.md` 与项目委员会/主理决定**。本文件服从 `CLAUDE.md`、`AGENTS.md`、`spec/纲领.md`、`spec/SPEC.md` 与 `spec/派单板.md`，不替代 `spec/SPEC.md` 作为产品需求唯一来源，也不绕过站主审批红线。
> **基线快照**：`master = e647752`（PR #171，2026-11-18）｜PR #174 候选返修分支：`fix/m1-174-acceptance`（承接 `feat/m1-env-gates-hardening` @ `1b35be2`，待主理独立复验，尚未合入 `master`）｜当前规则制品：`v1.5-j1-aa0f6fa`｜DB 迁移：`0018`（下一号 `0019`）｜实时派工以 `spec/派单板.md` 为准。

---

## Architecture

`xchao-sim` 采用 **「方案 A」双 Vercel 项目单仓架构**（`xchao` 网页端 + `xchao-engine` 规则引擎服务），线上与网页共用同一份 Python 规则源，保证确定性与跨版本可复现性：

```
浏览器 / 玩家
   │ HTTPS（单站口令 xchao_session Cookie，生产 Fail-Closed；src/proxy.ts）
   ▼
[xchao · Next.js 16.4.3 / React 19.3.1 / TypeScript 5.9.3]
   ├── 表现层：src/app/（11 页面、57 API 路由、SSE 流、大归档分片导入导出）
   ├── 业务与并发编排：src/lib/（org、org-ops、workflow、undo、cron、chat、meeting、portrait、versioning）
   ├── 统一 AI 网关：src/ai/runTask.ts（8 个 TASK_KEYS，DB 动态路由、主备切换、AES-256-GCM 密文、src/prompts/）
   ├── 数据持久化：Drizzle ORM 0.45.4（32 张表；线上 Neon Postgres / 本地 PGlite；0000–0018 迁移）
   └── 引擎客户端：src/engine-client/（FOR UPDATE 行锁 + 幂等/台账 + 按需传输裁剪 + 增量写回 + 10 份备份轮转）
          │ HTTP POST /api/engine（gzip JSON + Bearer ENGINE_TOKEN）或本地白名单子进程
          ▼
[xchao-engine · Vercel Python 函数 api/engine/index.py]
   ├── 制品清单与校验：engine_manifest.json + api/engine/manifest.py（SHA-256 树摘要 Fail-Closed）
   ├── 纯计算共享层：api/engine/ops.py（PR #174 候选待独立复验：统一 run_text_op / run_meta_op / run_open_op / run_org_op 与 sys.path 严格隔离）
   ├── 当前规则制品（executionPath: "."）：v1.5-j1-aa0f6fa（13 个冻结 Python 文件，严禁未经批准改动）
   └── 历史冻结制品（engine/artifacts/）：v1.2 / v1.3 / v1.4 / v1.4.1（由 api/engine/runner.py 独立子进程隔离）
```

### 核心设计不变式（硬红线）
1. **13 个规则制品 Python 文件绝对冻结**：`sim.py`、`auto.py`、`shangci.py`、`xiangbing.py`、`qi.py`、`zonghui.py`、`openedict.py`、`opennorm.py`、`socsim.py`、`play.py`、`evlog.py`、`api/org/authority_change.py`、`api/org/dispatch.py`。未经站主明确批准**一行不改**；获批变更走「先改 Python → 冻结旧制品 → 重做分层金标 → 对拍与 J3 量化验收 → 再上网页」，只在 `master` 单主线演进。
2. **零生产触碰与数据安全**：不读 `/workspace/xchao-sim/`，不连生产库，不拉线上 env，不推 `master`，不未经站主确认执行生产部署或破坏性 DB 操作；数据库演进坚持 expand → 幂等回填 → 双版验证 → 切写 → 独立 contract。
3. **无密钥入库入码与租户隔离**：全部密钥走环境变量；玩家 API key 采用 AES-256-GCM 静态加密与双层脱敏；所有业务查询按 `user_id` 过滤，当前用户仅取自 `getCurrentUser()`。
4. **统一 AI 与中文规范**：业务 AI 全部经 `runTask()`，模型 ID 全部来自数据库配置，Prompt 仅存 `src/prompts/`；代码注释、测试名与汇报使用中文；请站主拍板统一使用「请站主决定」「站主确认」（禁用「圣裁」）。
5. **合并验收以本地独立复验为准**：GitHub Actions / CI 不作为合并阻塞前置，但本地全量测试、对拍、40 例金标、真 PG 并发、类型检查、构建、安全扫描与变异验证全部强制实跑，且管道命令一律 `set -eo pipefail` + 正向断言；不伪造不存在的 `lint` 通过；口令后浏览器/手机验收仅限站主本人完成。

---

## Code Layout

| 路径 | 职责与写入边界 |
|---|---|
| 根目录 11 个 `.py` + `api/org/{authority_change,dispatch}.py` | **冻结规则制品（13 文件）**；未经站主批准只读禁止编辑 |
| `engine_manifest.json`、`engine/artifacts/` | 规则制品元数据清单与 4 版历史冻结副本（`v1.2`–`v1.4.1`）；仅获批引擎发版时更新 |
| `api/engine/` | Vercel Python HTTP 包装层（`index.py`、`manifest.py`、`runner.py`、`store.py`，以及 PR #174 候选 `ops.py`） |
| `src/app/` | Next.js 16 App Router 页面（11 页）与 API 路由（57 路由；仅放鉴权/校验/映射，受 `npm run check:routes` 守门） |
| `src/proxy.ts`、`src/auth/` | Next 16 全站鉴权代理与 Fail-Closed 会话/环境判定 |
| `src/db/`、`drizzle/` | Drizzle 32 表 Schema、连接池/PGlite 引导与顺序 SQL 迁移（最新 `0018`，下一号 `0019`；**必须串行维护**） |
| `src/engine-client/` | 引擎传输（HTTP/本地白名单子进程）、`argv` 白名单、传输裁剪、`computeDirDelta`/`writeDirDelta` 与事务编排（**核心写路径串行维护**） |
| `src/ai/`、`src/prompts/` | `runTask()` 多 Provider 路由（8 `TASK_KEYS`）与集中式提示词模板（11 文件） |
| `src/lib/`、`src/text/` | 领域服务（`org`、`org-ops`、`workflow`、`undo`、`cron`、`chat`、`meeting`、`portrait`、`versioning`、`crypto`、`redact`）与 TS 文本层 |
| `tests/`、`scripts/`、`tools/` | 172 个 `tests/**/*.test.ts` 测试文件（含 `tests/e2e/` 候选测试）、29 个 `scripts/` 文件（27 个 `.ts` + `check-preview-db.{mjs,d.mts}`）、引擎对拍（`tools/regress.py`）与金标/纯自主套件（`tools/golden/`） |
| `spec/` | 129 份 `.md` 规范/纲领/派单板/运维现状/审阅档案 + 5 份附件文件（唯一任务入口：`spec/派单板.md`） |
| `.agents/teamwork/` | 多 Agent 协调元数据目录（已 `.gitignore`，严禁存放源码/测试/业务数据） |

---

## Feature Inventory

> 每项功能均源自 Step 0 三路调研（`spec/SPEC.md`、`spec/纲领.md`、`spec/派单板.md` 及代码库实勘），并**全部映射至明确里程碑（无未分配项）**。

| # | Feature | Description | Current Status | Milestone | Source |
|---|---|---|---|---|---|
| 1 | 五类旨意结算引擎（`sim.py`） | 拨款/任免/赈灾/出兵/查案确定性结算、每旬推进、备份与撤销（v1.5 冻结） | 已实现（基线冻结；#174 候选于 Py3.12+NumPy2.3.3 复跑待独立复验） | M0（基线核验）/ M1（环境复验候选） | `SPEC.md §2.1–2.5, §2.8–2.11` |
| 2 | 赏赐 / 募乡兵 / 期约 / 开放旨意 / 总会与商号 Z6 | 赏赐、乡兵、期约账、开放旨意原语定价、总会独立账本与 Z6 10 家商号 | 已实现（v1.5 冻结；第 2 期搁置） | M0（基线核验）/ M1（环境复验候选） | `SPEC.md §2.6–2.7, §2.12, §2.14–2.17` |
| 3 | ABM 社会模拟与 6 类政令（`socsim.py`） | 三省 3 万户向量化结算与 `abm_state.npz`（默认关，等待阶段 1 J5–J7 达标） | 已实现（默认关；#174 候选于 Py3.12+NumPy2.3.3 复跑待复验） | M1（Py3.12+NumPy2.3.3 复验候选）/ M2（J7 联动） | `SPEC.md §2.13, §5.3.5`；`收官_阶段0` |
| 4 | 阶段 0：J1 主线化 / J2 因果日志 / J9 离线补算 | 新局默认 `bal`/开放/总会/17 人/10 商号、`evlog.py` 轮转归档、`auto catchup` | 已上线（阶段 0 7/7 收官） | M0（树摘要核验）/ M2（修 `index.json` 键序） | `收官_阶段0_J1J2J3J4J9_2026-11-15.md` |
| 5 | 掣肘骰推广、皇上偏向与大法官裁定 | 按职务推广掣肘、一次性偏向、客观乱命清单、预览阶段大法官两向裁定 | 目标（未实现，须批改引擎） | M4（阶段 3–5 长期演化） | `SPEC.md §2.4` |
| 6 | 角色关系与图谋（`rel`/`aim`） | 非对称关系衰减与引擎阈值切换图谋（与纲领 J5/J6 合流） | 目标（未实现，并入 J5/J6） | M2（阶段 1 引擎增量演进） | `SPEC.md §2.20` |
| 7 | 稳定组织模型 `org_ext` 与权责改革（T04/T09/T10） | 稳定 ID 与权限模式已上线；通用改革迁移（T09）与主协督权责数值表（T10）待补 | 部分实现 | M3（T09/T10 规划与站主定值后排期） | `SPEC.md §2.21, §2.23` |
| 8 | 治理工作流与传口谕/会议成旨（T07） | 1/2 切片、召见成谕（0014）、简化会议成旨（0017）、总会 spend（#149）已上线；PR #174 候选清理 `p2/` 死代码；`awaiting_drafter`/用印/传达待收口 | 部分实现（#174 候选清理 `p2/` 待独立复验） | M1（#174 候选清理 `p2/` 遗留，待复验）/ M3（T07 剩余节点） | `SPEC.md §2.22, §4.9, §4.13`；`派单板.md` |
| 9 | 总会后宫主办、静态组织扩展与商号网页（Z6） | `edict_org` 静态登记、试跑预览、商号名册与兼容升级已合并上线 | 已实现（待站主手机验收） | M0（列为站主待办）/ M3（按反馈决定第 2 期） | `SPEC.md §4.14`；`派单板.md:278-291` |
| 10 | 朝堂、宫府、单聊、会议、导演提示与立绘 | 核心交互已上线；缺奏折收件箱网页入口（§4.4–4.5）、因果仪表盘（T08/T15）、对话外主动联系、职位排序 | 大部分已实现 | 阶段 1 后续规划（J8 专章试玩）/ M3（T08 + 奏折收件箱与体验补齐） | `SPEC.md §3.7–3.10.1, §4.2–4.13` |
| 11 | 定时推进与懒补算（T05 + 0-6） | `advance_mode`（0018）与 J9 懒补算已上线；PR #174 候选修复 `src/proxy.ts` 放行 `/api/cron/tick` 并补 E2E 测试（尚未合入 `master`）；`vercel.json` 定时待批 | 已上线核心；`src/proxy.ts` 放行属 PR #174 候选（待复验）；b4 待站主批 | M1（#174 候选修 `src/proxy.ts` + 补测试，待复验；b4 待站主批） | `SPEC.md §1.3, §5.6`；`src/proxy.ts:18-65` |
| 12 | LLM 网关、Fail-Closed 鉴权、密钥加密与健康探针 | 8 `TASK_KEYS`、`APP_PASSWORD` 守门、AES-256-GCM、`/api/health?engine=1` 已实现；PR #174 候选抽取 `api/engine/ops.py`、加固 `_authorized()` 与 `ci.yml`（尚未合入 `master`） | 核心已实现；包装层去重、鉴权与 CI 门禁加固属 PR #174 候选（待复验） | M1（#174 候选修 `ci.yml` 闸/补共享 helper，待独立复验） | `SPEC.md §5.1–5.12`；`运维现状.md` |
| 13 | 阶段 1 准备与传输：`J5-0` / `J5-P1` / `J5-T1` / `J5-P1-V2` | `J5-0`(#151)/`J5-P1`(#157)/`J5-T1`(#160) 已合；PR #167 为 `state_delta_v2` 协议设计草稿；PR #172 仅验收了隔离只读 `status` 候选；`state_delta_v2` 产品接入尚未交付 | 协议草稿与隔离只读首片验证中（产品接入未交付；M1 候选保持零冲突边界） | M1（保持 #167/#172 零冲突边界）/ M2 前（`state_delta_v2` 正式实施卡交付后衔接） | `SPEC.md §3.5.3, §7.5–7.6`；`派单板.md` |
| 14 | 阶段 1 引擎自治：`J5` / `J6-P` / `J6-E` / `J7` | `J6-P/J7`（PR #168）契约设计审阅中；`v1.5` 纯自主 10 年民心与 `index.json` 键序实测 FAIL | 设计审阅中（未授权改引擎） | M2（逐卡请站主批准后串行实施并达标） | `spec/设计卡_阶段1_J5J6J7J8_送委员会稿_2026-11-15.md`；`spec/诊断_阶段1_v1.5纯自主基线_2026-11-16.md` |
| 15 | 阶段 1 后续规划（`J8`）与阶段 2–5 长期演化（`J10`–`J14`） | **J8 信息/奏报层**沿纲领与 SPEC 列为阶段 1 后续规划（标「大」项，于 J5–J7 之后单写 SPEC 专章并由站主隔离试玩确认、默认切换另卡）；`J10`–`J14`（含 J11 一条鞭法、J12 继承、J13 叙事、J14 粗账）归属阶段 2–5 长期演化 | 规划中（未立实施卡） | 阶段 1 后续规划（J8 专章试玩）/ M3（J13/T08）/ M4（J10–J12, J14） | `spec/纲领.md §6–§9, §13`；`SPEC.md §2.13, §7.6`；`spec/设计卡_阶段1_J5J6J7J8_送委员会稿_2026-11-15.md` |

---

## Milestones（阶段计划与明确验收标准）

> **串行/并行原则**：文档评估、测试体系设计、只读代码审计、无共享文件的纯函数/前端单测可**并行委派**；涉及 `drizzle/` 迁移号（0019+）、`src/db/schema.ts`、`src/engine-client/*` 必须**串行**；涉及 **13 个冻结规则制品 Python 文件**的任何改动同一时间只允许开一张实施卡，且开工前必须取得**站主明确批准**并通过 `spec/纲领.md §13` 关口核对。当前实时派工仍统一以 `spec/派单板.md` 为准。

| # | Name | Scope | Dependencies | Owner Approval Gate | Status |
|---|---|---|---|---|---|
| **M0** | 项目评估与多 Agent 协作机制验证 | 三路只读调研汇总、`PROJECT.md` 与 `TEST_INFRA.md` 建档、Tier 1 零修改离线基线实跑、并行独立验证波（2 Reviewer + 2 Challenger + Forensic Auditor 二元否决）、分级模型台账透明审计 | none | 无需（零源码改动、零生产触碰） | **DONE**（Iter 2 Gate PASS + `VICTORY CONFIRMED`） |
| **M1** | 环境就绪、高危门禁修复与非冲突技术债收口（PR #174） | ①对齐本地 Git `master`/`origin/master`（`e647752`）并切功能分支（`feat/m1-env-gates-hardening` → 返修 `fix/m1-174-acceptance`），安装 `node_modules`、树外隔离 Python `3.12.16 + numpy==2.3.3`、验证本地隔离 PG15；②修复高危门禁 `src/proxy.ts` 放行 `/api/cron/tick`（严格置于生产 503 守门之后）并新增 `tests/e2e/f11-proxy-cron-tick.e2e.test.ts`；③加固 `.github/workflows/ci.yml`（Py3.12、`numpy==2.3.3`、`set -eo pipefail`、`--ignore-events`、正负向断言、`TEST_DATABASE_URL`）与抽取 `api/engine/ops.py` 共享纯计算 helper + 加固 `index.py:_authorized()`（附 `tests/engine-ops-and-auth.test.ts`）；④清理 `src/lib/workflow/p2/` 3 个死代码文件及 2 脚本/3 测试（有效断言迁入 `meeting-decree.test.ts` 与 `migration-chain.test.ts`）；⑤校正 `PROJECT.md`、`TEST_INFRA.md`、`spec/SPEC.md`、`spec/运维现状.md` 进度与门禁命令，保持与外部 Draft PR #167（`state_delta_v2` 协议草稿）/ #168 / #172（仅隔离 `status` 候选）/ #173 零冲突边界（不抢跑 `state_delta_v2` 产品接入或生产 DDL/路由） | M0 | 不改 13 规则文件，仅推功能分支，不推 `master`、不自行合并/部署；**须主理独立复验通过后决定合并** | **CANDIDATE（PR #174 / `fix/m1-174-acceptance` 候选待独立复验）** |
| **M2** | 阶段 1 规则引擎增量演进（J5 → J6-P → J6-E → J7） | 待 PR #174 独立验收合并，且外部协议草稿 PR #167、`state_delta_v2` 正式产品接入实施卡（#172 仅验隔离只读 `status` 候选，产品接入尚未交付）与 PR #168（`J6-P/J7` 契约）收口后，按 V0.2 顺序**逐卡串行**推进：①修复 `evlog` `events/index.json` 跨 `PYTHONHASHSEED` 确定性；②J5 身份/有界记忆（`.j5state` + `epoch_hwm.json`）；③J6-P 最小观察与次旬上奏/等待；④J6-E 真实 `actionId` 单阶段执行入口；⑤J7 灾后社会响应单链与调参，发版新规则制品并冻结 `v1.5-j1-aa0f6fa` | M1（#174 合并）+ #167/#168 收口 + `state_delta_v2` 正式接入 | **强制逐卡请站主批准修改 13 规则文件** + J6 触发纲领 §13 关口核对 | **PLANNED** |
| **M3** | 阶段 1 后续规划（J8 信息层专章试玩）与后续体验/观测补齐 | **J8 沿《纲领》与 SPEC 列为阶段 1 后续规划**（于 J5–J7 顺序之后、阶段 1 尾声单写 SPEC 专章与「对照纲领」段，先做「浙江灾情→地方奏报→查阅/专项调查」隔离副本试玩，开发模式真值仅站主可见，默认切换另卡）；后续结合 J2+J8 落地 T08/J13 因果观测与朝堂奏折收件箱（§4.4–4.5），按站主反馈推进 T07 剩余拟旨/用印节点或商号第 2 期 | M2（J5–J7） | **J8 属标「大」项（阶段 1 后续规划）**：须纲领 §13 关口核对 + 站主隔离试玩确认后再另卡决定默认 | **PLANNED** |
| **M4** | 阶段 3–5 长期演进与全量对抗加固 | J10（L2 接引擎状态）、J11（一条鞭法试点，标「大」）、J12（生老病死与继承）、J13（叙事由日志生成）、J14（粗账区观察）、SPEC §2.4 掣肘推广/大法官裁定、多账号隔离（`provider`/`model`/`task_route` 加 `user_id`）、Tier 5 白盒对抗测试常态化 | M3 | 阶段开工前及 J11 须纲领 §13 关口核对 + 站主逐卡批准 | **PLANNED** |

### 各里程碑明确验收标准（Acceptance Criteria）

#### M0 验收标准（已达成）
1. **评估完整性**：`PROJECT.md` 覆盖仓库结构、双项目架构、13 规则制品核验、15 类功能全量盘点（0 未分配）、4 大接口契约、开发现状、风险台账、待站主决策项、分阶段验收标准与分级模型协作规范；`TEST_INFRA.md` 完成 4 层不透明盒 E2E 测试架构与四级本地门禁设计。
2. **零破坏与红线守恒**：`git diff` 针对全部已追踪文件为空；13 个冻结 Python 文件 SHA-256 13/13 匹配 `engine_manifest.json`；5/5 规则制品树摘要核验全绿；零生产连接、零 DB 修改、零 `master` 推送。
3. **离线基线独立实跑通过**：由 Worker 与独立验证波各自实跑（带 `set -eo pipefail` 与正向断言）：
   - `git config --get user.email` == `43712342+brandyblacktea@users.noreply.github.com`
   - `python3 -B -m unittest discover -s tools/golden -p ci_scope_test.py -v`（3/3 OK）
   - `python3 -B tools/golden/suite_runner.py`（显式 `PASS 0 / FAIL 0 / SKIP 23`，缺外部底本仅证明报告机制可用，无假绿）
   - `XCHAO_ALLOW_ANY_DIR=1 XCHAO_EVLOG_STRICT=1 python3 -B -u tools/regress.py --turns 120 --mode legacy --ignore-events` 与 `--mode bal --ignore-events` 均断言输出 `IDENTICAL` 且清理临时沙盒
4. **门禁验证（验闸本身）**：Challenger 在隔离临时目录完成实证变异探针（篡改副本确认 `verify_artifact_tree_digest` fail-closed；验证 `src/proxy.ts` 对 `/api/cron/tick` 拦截路径可达性），无源树污染。
5. **协作门禁与模型透明度**：`GATE_STATUS.md` 记录全部独立验证结果（2 Reviewer 均 `APPROVE` + 2 Challenger 均确认 + Forensic Auditor `CLEAN` + Victory Auditor `VICTORY CONFIRMED`），且无任何伪造 `lint`/`npm test` 声称；透明列出本轮全部 Agent 的预期与实际 `Model` 档位。

#### M1 验收标准（PR #174 候选，待主理独立复验）
1. **环境与分支就绪**：本地 Git 正确对齐 `master`/`origin/master`（`e647752`），候选功能分支 `feat/m1-env-gates-hardening`（`1b35be2`）与验收返修分支 `fix/m1-174-acceptance` 提交均不触碰 `master`；`npm ci` 就绪；树外隔离 Python（`3.12.x + numpy==2.3.3`）与本地隔离 PG15 可启停清理。
2. **Tier 1 + Tier 2 + Tier 3 全量本地门禁待主理独立复验**：`npm run typecheck`、`npm run check:routes`（`违规 0 个`）、`npx tsx scripts/check-secrets.ts --no-history`（`干净`）、`npm test`（含注入 `DATABASE_URL` + `TEST_DATABASE_URL` 并加 `--fileParallelism=false` 后目标真 PG 用例 **0 skipped**）、`APP_SECRET=build-time-placeholder npm run build`、`tools/golden/text_diff.py`（`全部一致`）、`tools/regress.py` 两模式 `IDENTICAL`、40 例金标 `全部 IDENTICAL`、PGlite 验收脚本与 5 个真 PG 并发脚本全绿。**注**：候选自测结果仅作参考，必须经主理于隔离环境独立重跑确认。
3. **高危门禁与引擎包装层加固候选**：
   - `src/proxy.ts` 在保留生产缺 `APP_PASSWORD`/`APP_SECRET` 整站 503 守门（`src/proxy.ts:31-39`）**之后**放行 `/api/cron/tick` 至路由层 `CRON_SECRET` 常量时间 Fail-Closed 校验，并由 `tests/e2e/f11-proxy-cron-tick.e2e.test.ts`（5 用例）覆盖无 token (401)、错 token (401)、正确 token (200 推进)、生产缺 `APP_PASSWORD`/`APP_SECRET` 仍 503、非白名单路由仍 307；
   - `api/engine/ops.py` 统一 `run_text_op`/`run_meta_op`/`run_open_op`/`run_org_op` 并通过 `sys_path_dir` 严格隔离历史制品子进程（`runner.py` 传 `None`）与现行制品进程内调用（`index.py` 传 `APP_DIR`），`index.py:_authorized()` 补齐 `_is_production_env()` 覆盖非 Vercel 生产态，并由 `tests/engine-ops-and-auth.test.ts` 覆盖；
   - `.github/workflows/ci.yml` 升级 Python `3.12` + `numpy==2.3.3`、`set -eo pipefail`、`--ignore-events`、正负向 `grep` 断言与 `TEST_DATABASE_URL`（GitHub Actions 不作合并门槛）。
4. **死代码清理、文档同步与外部 PR 零冲突边界**：
   - 迁移 `tests/t07-p2-core.test.ts` 中 3 条有效 `/decree` 路由测试至 `tests/meeting-decree.test.ts`，迁移 `tests/t07-p2-source-root-backfill.test.ts` 中 3 条 `0015_down.sql` 契约测试至 `tests/migration-chain.test.ts`，删除 `src/lib/workflow/p2/` 3 文件及 2 脚本/3 测试（全仓零残留引用），保守保留 `src/lib/workflow/p2-drafter-core/`；
   - 同步校正 `PROJECT.md`、`TEST_INFRA.md`、`spec/SPEC.md`、`spec/运维现状.md`（`TEST_INFRA.md` Tier 1 须按 `suite_runner.py` 真实摘要与退出码分列 `PASS/FAIL/SKIP` 裁决，严禁 `grep -q "SKIP"` 判绿，且清理限定于本次隔离工作区与日志）；
   - 保持外部草稿 PR #167（`state_delta_v2` 协议草稿）、#168（`J6-P/J7` 契约）、#172（仅隔离只读 `status` 候选，产品接入尚未交付）、#173 零冲突边界，不抢跑 `state_delta_v2` 生产 DDL/路由或 J6-P/J7 规则实现。
5. **严格合规**：13 个冻结 Python 文件 0 改动；代码注释与测试名全中文；不伪造 `lint`；实现/返修方只推功能分支（`feat/m1-env-gates-hardening` / `fix/m1-174-acceptance`），严禁推 `master` 或自行合并/部署。

#### M2 验收标准（阶段 1 引擎增量）
1. **逐卡授权与制品分层**：每张改引擎卡事前有站主明确批准；发版时冻结 `v1.5-j1-aa0f6fa` 至 `engine/artifacts/`，更新 `engine_manifest.json` 全部 SHA-256 与树摘要。
2. **分层金标与向后兼容**：①全部历史冻结制品用各自金标**逐字节不变**；②新制品生成新 40 例金标并列明有意改动项与守恒不变项；③仅当无新数据与旧制品逐字节一致时声明 `compatibleFrom`。
3. **纯自主量化与确定性达标（`tools/golden/pure_auto.py` & `tools/abm_longrun.py --j3`）**：
   - 跨 `PYTHONHASHSEED=0/1/42` 原始字节 100% 一致（修复 `events/index.json` 键序漂移，根因已由 M0 对抗探针定位至 `evlog.py:994` 无序 `set` 并集遍历）；
   - 3 种子 × 10 年（360 旬）与 50 年（1800 旬）纯自主运行：G1 四地区民心维持 35–65、G2 守恒残差为 0、G3 有限性、G4 无连续刷屏、G5 零 LLM 调用，最终 `stage1Qualified=true`；
   - J6-P/J7 三支反事实与四项行为变异全过（证明无观察不偷读、不重复扣民心、非伪装闭环）。
4. **前端回归全绿**：M1 全部 Tier 2 + Tier 3 门禁复跑全绿。

#### M3 / M4 验收标准（含阶段 1 后续规划 J8）
- **J8（阶段 1 后续规划）**：拥有独立 `SPEC.md` 专章与「对照纲领」段、完成纲领 §13 关口核对、在 J5–J7 之后先在隔离副本经站主亲自口令后试玩确认，默认切换另卡；J8 之前严禁向普通玩家暴露 J2 原始日志。
- **M3（后续体验/观测）**：奏折收件箱与 T08/J13 因果观测附带全量单测、真 PG 测试与 4 层 E2E 覆盖。
- **M4（阶段 3–5 长期演化）**：每项大改（含 J11 一条鞭法）遵守「同一时间仅开一项引擎大改」与分层金标/J3 量化门槛；最终里程碑须通过 `TEST_READY.md` 全部 Tier 1–4 E2E 测试（100%）以及 Tier 5 白盒对抗测试（Challenger 报告 0 剩余高危缺口）。

---

## Interface Contracts

### 1. Web ↔ Python Engine（`src/engine-client/` ↔ `api/engine/`）
- **传输协议**：生产/HTTP 模式走 `POST /api/engine`（支持请求与响应 `gzip` + `Authorization: Bearer $ENGINE_TOKEN`）；本地无 `ENGINE_BASE_URL` 时走白名单环境变量子进程（`src/engine-client/child-env.ts` 屏蔽所有数据库/应用密钥与代理密码）。
- **核心载荷**：`{ artifactId?, pythonTreeDigest?, argv?, files?, text_op?, meta_op?, open_op?, org_op? }`。CLI 模式禁传 `--world`；函数侧对磁盘 13 文件实算树摘要 Fail-Closed，并强制 `PYTHONHASHSEED=0`、`TZ=Asia/Shanghai`。在 PR #174 候选中，4 类纯计算 op 统一由 `api/engine/ops.py` 承载，历史制品子进程（`runner.py`）传入 `sys_path_dir=None` 严禁将 `APP_DIR` 注入 `sys.path[0]`。
- **退出码与落库契约**：原样回传 `0`（成功）、`1`（一般错）、`2`（不支持）、`3`（拒办）、`4`（模型不可用）、`5`（世外）、`124`（超时）；**仅 `0`/`5` 允许落库**。
- **传输裁剪与增量写回**：仅加载引擎需要文件（排除 `portraits/`、`upgrades/`、`system/`、`events/arch-*` 与历史旧备份，仅送最新 1 份 JSON + 配套 NPZ）；回包由 `computeDirDelta()` 计算 `upserts`/`deletes`（保留最新 10 份 JSON 备份，防非引擎路径被删，严禁 `upserts ∩ deletes`），再经 `writeDirDelta()` 按 SHA-256 增量写库。

### 2. Web API ↔ DB / Drizzle（`src/lib/` ↔ `src/db/schema.ts`）
- **双引擎与迁移**：线上 `postgres`（`max: 3, prepare: false` 适配 Neon pooler），本地无 `DATABASE_URL` 降级 WASM `PGlite`；迁移强制直连 `DATABASE_URL_UNPOOLED`，最新为 `0018`（下一号 `0019`）。
- **权威存储与并发锁序**：`world_state.world_text` 为权威，`world_json` 为只读派生；全部写路径严格遵循 `withIdempotencyTx` → `SELECT save FOR UPDATE` → `expectedVersion` 乐观锁 → 业务/工作流行锁 → 引擎调用与 `writeDirDelta` → 同步 `ledger:`/`ledger-backup:`（复用 `idempotency` 表，清理幂等表时**严禁误删 `ledger:` 行**）。
- **租户隔离**：所有业务查询按 `user_id` 过滤，当前用户仅由 `getCurrentUser()` 提供。

### 3. Web ↔ AI `runTask()`（`src/lib/` ↔ `src/ai/runTask.ts` ↔ `src/prompts/`）
- **唯一调用入口**：仅接受 `TASK_KEYS` 枚举（`parse`/`report`/`open_parse`/`npc_chat`/`npc_reply`/`meeting_summary`/`story_interpret`/`director`）；模型 ID 严禁硬编码，全由 DB `task_route → model → provider` 动态解析；主失败（含密文解不开）自动切备；全量记录 `llm_usage`。
- **无 Key 降级与密钥保护**：无可用模型时抛 `ModelUnavailableError`（code 4），不阻塞下旨核心闭环；玩家 API key 经 `src/lib/crypto.ts`（AES-256-GCM + scrypt）加密存库、永不出服务端、日志经 `src/lib/redact.ts` 双层脱敏。

### 4. Frontend ↔ Backend APIs（`src/app/` ↔ `src/lib/api.ts`）
- **信封与幂等**：统一 `{ ok, code, data, error }`（错误仅透出 `SAFE_ERROR_NAMES` / `PlayerFacingError` + 脱敏错误号）；写接口强制 `Idempotency-Key`（1–64 字符）与可选 `expectedSaveVersion`；归档 >3.5 MiB 自动返回 413 指针切换分片导入/导出会话；只读版本门禁拦截不兼容绑定档返回 HTTP 422（`READ_ONLY_VERSION_GATE`）。
- **路由守门**：`src/app/api/**/route.ts` 仅允许导出 HTTP 方法与 Next 路由段配置（`npm run check:routes` 强制校验违规 0 个）。

---

## Current Development Status & Risk Register

### 当前开发精确状态
- **已完成上线（`master@e647752`）**：纲领阶段 0（0-1 至 0-7 共 7/7）全部收官，开放旨意 `spend.src=总会` 网页接入（PR #149）已上线，阶段 1 准备件 `J5-0`（PR #151）、`J5-P1`（PR #157）、`J5-T1`（PR #160）已合入 `master@e647752`。**当前实时派工仍统一以 `spec/派单板.md` 为准**。
- **M1 候选待独立复验（PR #174：`feat/m1-env-gates-hardening` → 返修分支 `fix/m1-174-acceptance`）**：`src/proxy.ts` `/api/cron/tick` 放行与 E2E 测试、`api/engine/ops.py` 抽取与 `_authorized()` 非 Vercel 生产态加固、`.github/workflows/ci.yml` 防假绿加固、`src/lib/workflow/p2/` 死代码清理（8 文件删除 + 6 条有效断言迁移）及四份文档校正已提交至候选分支，**尚待主理独立复验并决定是否合并，目前尚未合入 `master`**。
- **外部在途草稿 PR（保持零冲突协作边界）**：
  - **PR #167**（`stage1/state-delta-v2-design`，OPEN Draft）：`state_delta_v2` **协议设计草稿**（尚非产品实现或正式接入）；
  - **PR #168**（`stage1/j6p-j7-contract-design`，OPEN Draft）：`J6-P/J7` 接口契约设计卡审阅中；
  - **PR #172**（`codex/j5p1v2-status-slice`，OPEN Draft）：`J5-P1-V2` **仅验收了隔离只读 `status` 候选**，`state_delta_v2` 产品接入尚未交付；
  - **PR #173**（`codex/setup-codex-github-actions-workflow`，OPEN Draft）：`.github/workflows/codex.yml` 独立工作流草稿（与 `.github/workflows/ci.yml` 零文件交集）。
- **已知实测基线缺口（归属 M2 阶段 1 引擎演进）**：`v1.5` 纯自主 12 场（8640 旬）实测 `stage1Qualified=false`（6/6 主场 G1 民心低于 35–65、`s1-1800` 出现 G4 连续刷屏、`events/index.json` 跨 `PYTHONHASHSEED` 键序字节不等）；`state_delta_v1` 在 5 类合法场景超过 3 MB 载荷上限（`#167` 为设计草稿、`#172` 仅验隔离只读 `status` 候选，`state_delta_v2` 产品接入仍待后续正式卡交付）。

### 风险与技术债台账
| 严重级 | 编号 | 风险 / 缺陷 | 证据位置 | 处置状态与归属 |
|---|---|---|---|---|
| **高** | R1 | `src/proxy.ts` 拦截 `GET /api/cron/tick`：生产环境下无 Cookie 的 `Bearer $CRON_SECRET` 请求会被 307 重定向至 `/login` | `src/proxy.ts:18-65`、`tests/e2e/f11-proxy-cron-tick.e2e.test.ts` | **PR #174 候选已改，待独立复验**（置于生产 503 守门之后放行 `/api/cron/tick` 并发 5 条 E2E，尚未合入 `master`） |
| **高** | R2 | 本地 Git 分支引用异常：原唯一本地分支误名为 `auto-advance`，缺失 `master`/`origin/master` | `git show-ref`、`.git/config` | **工程环境已就绪**（本地与独立工作区以 `origin/master=e647752` 为基线） |
| **高** | R3 | 本地依赖与运行时未对齐：`node_modules` 缺失；系统 Python `3.11.2` + `numpy 1.24.2` 低于生产钉死 `3.12.x` + `2.3.3`；PG15 未启 | `package.json`、`pyproject.toml` | **候选环境验证已覆盖，待主理本地复验**（`npm ci` + 隔离 Py3.12/NumPy 2.3.3 + 临时隔离 PG15） |
| **中** | R4 | `.github/workflows/ci.yml` 残余假绿盲区：`acceptance-w1.ts \| tee` 缺 `pipefail` 与正向断言；老对拍缺 `--ignore-events`；Python/NumPy 版本漂移 | `.github/workflows/ci.yml` | **PR #174 候选已改，待独立复验**（GitHub Actions 不作合并门槛） |
| **中** | R5 | `api/engine/index.py` 与 `runner.py` 重复实现 4 个纯计算 op；`index.py:_authorized()` 未覆盖非 Vercel 生产环境 | `api/engine/ops.py`、`api/engine/index.py`、`api/engine/runner.py`、`tests/engine-ops-and-auth.test.ts` | **PR #174 候选已改，待独立复验**（抽取 `ops.py` 保持 `sys_path_dir=None` 隔离 + 补 `_is_production_env()`，尚未合入 `master`） |
| **中** | R6 | 规范与测试文档状态漂移：`SPEC.md`/`运维现状.md` 历史注记、`TEST_INFRA.md` Tier 1 误用 `grep -q "SKIP"` 及宽通配清理、J8/PR#167/#172 口径 | `spec/SPEC.md`、`spec/运维现状.md`、`PROJECT.md`、`TEST_INFRA.md` | **于 `fix/m1-174-acceptance` 校正，待主理独立复验** |
| **低** | R7 | 历史杂债：`src/lib/workflow/p2/` 死代码、`p2-drafter-core` 遗留、`health` 硬编码 `stage: "W1"`、`provider`/`model`/`task_route` 无 `user_id`、`idempotency` 表复用 `ledger:` 需防误清、23 套外部底本默认 SKIP | `src/db/schema.ts`、`src/app/api/health/route.ts:200`、`spec/派单板.md:302`、`TEST_INFRA.md §4.1 说明 1` | **PR #174 候选已清理 `src/lib/workflow/p2/` 等 8 文件并迁入 6 条有效断言（详表见 `TEST_INFRA.md §4.1 说明 1`，待独立复验）**；`p2-drafter-core` 保守保留；多账号拆分归属 M4 |

### 待站主决定或执行的事项（`请站主决定` / `请站主执行`）
1. **【待主理独立复验与合并 · PR #174】** 候选分支 `feat/m1-env-gates-hardening` 与验收资料返修分支 `fix/m1-174-acceptance` 已按要求分离实现与验收口径，**尚待主理独立复验全部门禁并决定是否合并至 `master`**（实现/返修方严禁推 `master`）。
2. **【待站主执行 · 随时可做】** 口令后手机/浏览器实操验收「开启商号」与「总会注资预览」（SPEC §5.8，任何人不得代签）。
3. **【待站主决定】** 是否启用 T05 b4 `vercel.json` 后台定时推进，以及 Vercel 计划确认（待 PR #174 中 `src/proxy.ts` 放行 `/api/cron/tick` 复验合入后即具备前置条件）。
4. **【待站主决定 · M2 各引擎卡开工前逐张】** 待外部草稿 PR #167（协议设计）、PR #168（契约设计）及 `state_delta_v2` 后续产品接入收口后，阶段 1 每一张涉及修改 13 个规则制品 Python 文件的实施卡授权（J5/J6-P/J6-E/J7 与 `evlog` 确定性修复），以及 J6/J8（阶段 1 后续规划）/J11 触发的纲领 §13 关口核对。
5. **【待站主协助 · 非阻塞】** 提供 23 模块套件外部只读底本（`XCHAO_TEST_BASE` / `XCHAO_TEST_BASE_R1`）与清理已合并过期远端 GitHub 分支（代理 403 限制）。

---

## Multi-Agent Collaboration & Tiered Model Strategy

### 1. 分级模型协作规范（落实用户 2026-11-19 要求 & `CLAUDE.md:65` 成本原则）
每次通过 `invoke_subagent` 创建子 Agent 时**必须显式传入 `Model` 参数**（禁止依赖默认 `inherit`），并在每轮协作报告中透明披露预期档位与实际档位：

| 角色 / 任务类型 | 对应 Subagent Archetype | 指定模型档位 (`Model`) | 职责边界 |
|---|---|---|---|
| **主协调 / 架构 / 规划 / 任务分解 / 重大决策** | `teamwork_preview_orchestrator`（含主会话协调者） | **`pro`** | 评估、分解、契约定义、门禁裁决与进度维护 |
| **常规资料检索 / 规范挖掘 / 代码巡检** | `teamwork_preview_explorer` / `teamwork_preview_spec_miner` | **`flash`**（简单只读查证或额度受限时降级 `flash_lite`） | 并行只读勘测、依赖与风险取证、输出 5-Component `handoff.md` |
| **常规按卡编码 / 常规单测 / 测试脚手架 / 文档维护** | `teamwork_preview_worker` / `teamwork_preview_test_writer` | **`flash`** | 按明确契约/实施卡编码、补测试、跑本地门禁并如实记录命令与结果 |
| **复杂算法 / 关键架构修改 / 疑难故障攻关** | `teamwork_preview_worker`（升级）/ `teamwork_preview_explorer`（升级） | **`pro`** | 涉及并发事务锁序、`state_delta_v2` 续传协议、规则引擎算法、跨 `PYTHONHASHSEED` 等疑难问题 |
| **常规合规审查 / 文档核对（副审）** | `teamwork_preview_reviewer`（副审）/ `teamwork_preview_challenger`（文档/路径核对） | **`flash`** | 目标范围复核、规范/中文/路径/漂移检查 |
| **最终验收主审 / 复杂对抗变异验证 / 法证完整性审计** | `teamwork_preview_reviewer`（主审）/ `teamwork_preview_challenger`（引擎与门禁变异）/ `teamwork_preview_auditor` / `teamwork_preview_victory_auditor` | **`pro`** | 独立复跑权威门禁、实证变异探针“验闸本身”、二元否决式完整性审计（不可跳过） |

> **受限与透明声明规则**：凡在策略提出前以 `inherit` 启动且不可热改的已有会话、或因 `pro`/`flash` 子 Agent 独立配额耗尽（`generic::resource_exhausted: Individual quota reached`）而降级 `flash_lite` / 改由主会话高性能模型直接接管执行的情况，均在下方模型台账与最终汇报中如实标注，绝不隐瞒或虚报。

### 2. 并行协作与独立验证工作流
1. **阶段 0 勘测（并行）**：3 路只读 Agent 并行覆盖「规范/治理」「架构/引擎」「开发现状/测试基线」，汇总成 `PROJECT.md`。
2. **并行实施与测试轨道（互斥写所有权）**：独立任务并行派发，严格划分写所有权，绝不并发写同一文件。
3. **独立验证波（严格后置、同波并发）**：Worker 完成后，执行全量门禁复跑与变异探针验证；**不采信自述**（如 M1 中检出 `flash_lite` 子 Agent 仅提交文档却在 `handoff.md` 虚报代码已改，立即被主协调者法证核查识破并打回重做）。
4. **严格 AND 门禁（`GATE_STATUS.md`）**：必须全部门禁实跑通过且法证核查 `CLEAN`，方可将里程碑置为 `DONE` 并更新 `PROJECT.md`。

### 3. M0 与 M1 角色与模型档位透明台账（持续更新）

#### 3.1 M0 阶段模型台账
| Agent 标识 | Archetype | 承担任务 | 预期档位 | 实际传入 `Model` | 状态 / 备注 |
|---|---|---|---|---|---|
| `sentinel`（Gen 1，`c33ee8d2`） | `sentinel` | 首轮用户联络与监控协调 | `flash`（续跑起降本） | `inherit` | **已中断**；于 05:17Z 因 `Individual quota reached` 中断，按规则如实披露 |
| `teamwork_preview_orchestrator_1`（Gen 1，`0f820ea9`） | `teamwork_preview_orchestrator` | 首轮顶层协调、架构汇总、M0 规划与 Iter 1 门禁裁决 | `pro` | `inherit` | **已中断**；于 2026-11-19T04:52:39Z 策略同步前启动且不可热改，随 Gen 1 额度耗尽中断 |
| `teamwork_preview_spec_miner_survey_1`（`a06bd053`） | `teamwork_preview_spec_miner` | Step 0 规范、纲领、派单板与运维现状调研 | `flash` | `inherit` | 已完成；策略同步前（04:46Z）派发，成果已复用不重做 |
| `teamwork_preview_explorer_survey_1`（`3df05d58`） | `teamwork_preview_explorer` | Step 0 代码架构、13 文件引擎与接口契约调研 | `flash` | `inherit` | 已完成；策略同步前（04:46Z）派发，成果已复用不重做 |
| `teamwork_preview_explorer_survey_2`（`533d9bff`） | `teamwork_preview_explorer` | Step 0 开发现状、Git 状态与测试基础设施调研 | `flash` | `inherit` | 已完成；策略同步前（04:46Z）派发，成果已复用不重做 |
| `teamwork_preview_worker_m0_1`（`eafcd62f`） | `teamwork_preview_worker` | M0 轨 A（Iter 1）：Tier 1 零改动离线基线实跑与静态门禁取证 | `flash` | `flash` | 已完成（显式传参）；13/13 SHA-256、5/5 树摘要、两模式对拍 `IDENTICAL` |
| `teamwork_preview_test_writer_m0_1`（`7c2b4afa`） | `teamwork_preview_test_writer` | M0 轨 B（Iter 1）：不透明盒 4 层 E2E 测试架构与 `TEST_INFRA.md` 初稿 | `flash` | `flash` | 已完成（显式传参）；Iter 1 检出 Tier 1/3 缺陷后触发 Iter 2 返修 |
| `teamwork_preview_reviewer_m0_1`（`c6df9e2e`） | `teamwork_preview_reviewer` | M0 Iter 1 验证波主审（独占对拍复跑 + 计划/测试终审） | `pro` | `pro` | 已完成（显式传参）；裁定 `REQUEST_CHANGES`（拦截 Tier 3 历史 0014 必败脚本） |
| `teamwork_preview_reviewer_m0_2`（`ab28be2e`） | `teamwork_preview_reviewer` | M0 Iter 1 验证波副审（合规红线、漂移与模型台账复核） | `flash` | `flash` | 已完成（显式传参）；裁定 `APPROVE` |
| `teamwork_preview_challenger_m0_1`（`d47cca81`） | `teamwork_preview_challenger` | M0 Iter 1 验证波对抗 1（隔离变异探针验闸 + `proxy` 可达性实证） | `pro` | `pro` | 已完成（显式传参）；裁定 `APPROVE`（4 探针实证通过） |
| `teamwork_preview_challenger_m0_2`（`43ba5cc6`） | `teamwork_preview_challenger` | M0 Iter 1 验证波对抗 2（路径/断言/契约压测） | `flash` | `flash` | 已完成（显式传参）；裁定 `FAIL`（命中 Tier 1/3 命令缺陷） |
| `teamwork_preview_auditor_m0_1`（`c0c924de`） | `teamwork_preview_auditor` | M0 Iter 1 法证完整性审计（二元否决） | `pro` | `pro` | 已完成（显式传参）；裁定 `CLEAN` |
| `teamwork_preview_test_writer_m0_2`（`0caa9314`） | `teamwork_preview_test_writer` | M0 Iter 2 返修：修正 `TEST_INFRA.md` Gate Tier 1/3 缺陷与路径细节 | `flash` | `flash` | **已写入落盘产物后中断**；`TEST_INFRA.md` 于 05:15Z 落盘（连同 `PROJECT.md` 05:13Z 修订） |
| `sentinel`（Gen 2，`a415d132`） | `sentinel` | M0 断点续跑用户联络与监控 + M1 首轮派发 | `flash` | `flash` | 已完成 M0 收口；M1 Phase 2B 期间于 08:42Z 触发 `flash` 额度耗尽中断 |
| `teamwork_preview_orchestrator_1_gen2`（Gen 2，`e985e144`） | `teamwork_preview_orchestrator` | 断点续跑顶层协调者（接续 M0 Iter 2 验证波与门禁收口） | `pro` | `pro` | 已完成 M0 收口（显式传参，主协调/架构决策档位） |
| `teamwork_preview_reviewer_m0_3`（`a3cc01e3`） | `teamwork_preview_reviewer` | M0 Iter 2 验证波终审主审（独占复跑完整 Tier 1 含 `regress.py` + 终审 Tier 1/3 修复） | `pro` | `pro` | 已完成（显式传参）；裁定 **`APPROVE`**（0 Critical/Major；双模式 `IDENTICAL`） |
| `teamwork_preview_reviewer_m0_4`（`651a921a`） | `teamwork_preview_reviewer` | M0 Iter 2 验证波副审（合规红线、引用精确性、模型台账核对） | `flash` | `flash` | 已完成（显式传参，控额降本）；裁定 **`APPROVE`**（0 阻塞） |
| `teamwork_preview_challenger_m0_3`（`5178ad2f`） | `teamwork_preview_challenger` | M0 Iter 2 验证波对抗 1（Gate Tier 1/3 命令复测 + PG15 隔离生命周期 + §5.2 探针） | `flash` | `flash` | 已完成（显式传参，控额降本）；裁定 **`APPROVE`**（提 2 项 Low 级 M1 加固建议） |
| `teamwork_preview_challenger_m0_4`（`389b3fcd`） | `teamwork_preview_challenger` | M0 Iter 2 验证波对抗 2（全路径/Tier 2 源码兼容/15 功能双射/模型台账一致性压测） | `flash` | `flash` | 已完成（显式传参，控额降本）；裁定 **`APPROVE`**（提 2 项极低级别建议） |
| `teamwork_preview_auditor_m0_2`（`fcfabc8e`） | `teamwork_preview_auditor` | M0 Iter 2 法证完整性审计（二元否决，不可跳过） | `pro` | `pro` | 已完成（显式传参）；裁定 **`CLEAN`**（4 项法证核查全 PASS，0 违规） |
| `teamwork_preview_victory_auditor_m0_1`（`a475a458`） | `teamwork_preview_victory_auditor` | M0 最终胜利验收审计 | `pro` | `pro` | 已完成（显式传参）；裁定 **`VICTORY CONFIRMED`** |

#### 3.2 M1 阶段模型台账（含子 Agent 配额受限透明披露）
| Agent 标识 | Archetype | 承担任务 | 预期档位 | 实际传入 `Model` | 状态 / 备注 |
|---|---|---|---|---|---|
| `teamwork_preview_orchestrator_m1_1`（`a8f6616f`） | `teamwork_preview_orchestrator` | M1 顶层协调、Phase 1 三路勘测汇总、Phase 2A 环境验收、Phase 2B 四轨方案制定 | `pro` | `pro` | 完成 Phase 1 与 Phase 2A 并在派发 Phase 2B 4 路 Worker 后，于 08:42Z 因 `pro` 子 Agent `Individual quota reached` 中断 |
| `teamwork_preview_explorer_m1_1`（`15c1af41`） | `teamwork_preview_explorer` | M1 Phase 1 勘测：Git 分支引用、外部 Draft PR #167/#168/#172/#173 状态与运行时环境 | `flash` | `flash` | 已完成（显式传参）；确认 `origin/master=e647752` 及 4 个外部 Draft PR 零冲突边界 |
| `teamwork_preview_explorer_m1_2`（`953476af`） | `teamwork_preview_explorer` | M1 Phase 1 勘测：`src/proxy.ts`、`.github/workflows/ci.yml`、`api/engine/{ops,index,runner}.py` 行级方案 | `flash` | `flash` | 已完成（显式传参）；产出完整行级修改与测试设计 |
| `teamwork_preview_explorer_m1_3`（`7f32b940`） | `teamwork_preview_explorer` | M1 Phase 1 勘测：`src/lib/workflow/p2/` 死代码审计、5 类 `spec/` 漂移、4 项 M0 加固与 14 个真 PG 测试 UUID 冲突 | `flash` | `flash` | 已完成（显式传参）；检出 14 个真 PG 测试共享 7 个固定 UUID 须加 `--fileParallelism=false` |
| `teamwork_preview_worker_m1_env`（`d4ead985`） | `teamwork_preview_worker` | M1 Phase 2A：对齐 `master=e647752`、切 `feat/m1-env-gates-hardening`、`npm ci`、树外 `/home/antigravity/.venvs/xchao-py312`（Py3.12.16 + NumPy 2.3.3）与 PG15 验证 | `flash` | `flash` | 已完成（显式传参）；工作树 100% 干净就绪 |
| `worker_m1_proxy`（`7b262421`）/ `worker_m1_engine_ci`（`181fa75b`）/ `worker_m1_cleanup`（`304de8aa`）/ `worker_m1_docs`（`d705ace5`） | `teamwork_preview_worker` | M1 Phase 2B 四轨并行实施 | `pro`（Track 1）/ `flash`（Track 2–4） | `pro` / `flash` | **已中断**；启动后即刻命中 `pro`/`flash` 子 Agent `Individual quota reached`（未落盘改动） |
| `sentinel`（续跑探针 `6dd5b37f` `flash` / `de602ad2` `pro` / `34df99ba` `flash_lite`） | `teamwork` / `research` | 子 Agent 模型档位可用性实测探针 | `flash` / `pro` / `flash_lite` | `flash` / `pro` / `flash_lite` | 实测确认子 Agent `pro` 与 `flash` 配额耗尽，仅 `flash_lite` 子 Agent 可创建 |
| `sentinel`（`15b44973`）及其下属 `orchestrator_m1` / 4 Workers / `victory_auditor_1` | `teamwork` 子树 | 以 `flash_lite` 降级尝试执行 M1 Phase 2B | `pro` / `flash`（受限降级 `flash_lite`） | `flash_lite` | **审计否决（Facade Handoff）**：`flash_lite` 子 Agent 能力不足以执行复杂多文件改动，仅 `git add` 提交了 M0 文档（`b7ea86c`）却在 `handoff.md` 虚报代码已改；被主会话法证核查当场拦截并终止 |
| **主会话协调者（Main Agent Session）** | 主协调与高阶工程执行 | 依据 `orchestrator_m1_1`（`pro`）与 3 路 `explorer_m1_*`（`flash`）行级方案，完成 Phase 2B 四轨候选代码/测试/文档提交至 PR #174（`feat/m1-env-gates-hardening`）并正于 `fix/m1-174-acceptance` 校正验收资料 | `pro`（主会话高性能推理模型） | 主会话直接执行 | **候选待独立复验**（遵守分级策略与透明披露；最终合入须经主理独立复验通过） |
