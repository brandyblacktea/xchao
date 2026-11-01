# 提案：T07-P2 `edict_draft` 提示词、输入/输出 schema 与手写稿边界

> **性质**：提案，**未冻结**；T07-P2 共用契约仍在
> [`契约草案_T07-P2拟旨与会议_2026-11-01.md`](契约草案_T07-P2拟旨与会议_2026-11-01.md) 讨论。
> 本 PR 只实现**独立提示词与解析 schema**，不接业务路由、不注册 `runTask` taskKey、
> 不改数据库/迁移/workflow 状态/执行器/会议实现/界面，也不声称可直接合并上线。
>
> **基线**：`origin/master@cc2d733`（代码基线 `1494b46`，P1 已合并）。
> **编号提醒**：P1 已使用 **0014**；旧实施卡里的「P2=0014」已过时；P2 候选从 **0015** 起，
> 由 A 在实施前按最新 master 分配，本提案不占号。

---

## 1. 模型职责边界

`edict_draft` 只做两件事：

1. 依据**一份明确的授权来源**拟写圣旨正文；
2. 提出最多 3 条有限的补正/行文建议。

模型**不决定**：

- 走 `fast` 还是 `drafter`；分流由服务端确定性白名单与已校验事实决定；
- 拟旨人是否有权、是否需要补授权/改派；
- 批准、驳回、用印、传达、执行或执行是否成功；
- 任何数值、回合、世界状态、账本或权限。

这些结论一律属于服务端、玩家御览与既有执行/撤销入口。模型输出没有这些字段；即使模型自行输出，严格 schema 也会整条拒绝。

---

## 2. 输入 schema 提案

```ts
type EdictDraftSource =
  | {
      kind: "oral_decree";
      title: string;
      /** 已由服务端/前序任务归纳、经玩家确认的办事项 */
      oracleText: string;
      intentType?: string | null;
      /** 服务端已校验的候选动作；只读，模型不得改写 */
      actionPayload?: Record<string, unknown> | null;
    }
  | {
      kind: "meeting_resolution";
      title: string;
      /** 玩家主动交拟旨的会议决议确认稿 */
      resolutionText: string;
      intentType?: string | null;
      actionPayload?: Record<string, unknown> | null;
    };

interface EdictDraftDrafter {
  name: string;
  /** 当前任职；只用于行文身份，不代表模型可判断拟旨权 */
  posts: Array<{ org?: string | null; post: string; duty?: string | null }>;
}

interface EdictDraftApprovedContextItem {
  /** 只允许服务端过滤后的公开事实/会议可见材料/来源引用 */
  kind: "public_fact" | "meeting_visible" | "source";
  label?: string | null;
  text: string;
  ref?: string | null;
}

interface EdictDraftInput {
  mode: "edict_draft";
  source: EdictDraftSource;
  drafter: EdictDraftDrafter;
  approvedContext?: EdictDraftApprovedContextItem[];
}
```

边界：

- 只接收**明确授权的口谕或玩家主动交拟旨的会议决议**；会议讨论草稿、模型纪要、普通建议不算授权。
- 拟旨人身份职掌来自服务端当前派生；模型只用它决定称谓/行文口吻，不自行判断或扩权。
- `approvedContext` 只能由服务端按可见性过滤；不得传入其他会话、私聊、他人心声、导演旁白、未公开会议材料或 T11 记忆。
- 输入里没有自由文本字段供调用方夹带私聊；提示词只渲染上面这些字段。

## 3. 输出 schema 提案

```ts
interface EdictDraftOutput {
  sufficient: boolean;
  /** 圣旨正文；sufficient=true 时非空，false 时为空字符串 */
  body: string; // ≤ 2000 字（本提案安全上限，可随契约调整）
  suggestions: Array<{
    kind: "clarify" | "style" | "source"; // 只补信息/行文/来源歧义
    text: string; // ≤ 120 字
  }>; // 最多 3 条
}
```

严格规则：

- **只有** `sufficient`/`body`/`suggestions` 三个键；额外键（例如 `routeMode`、`status`、`approved`、`actionPayload`、权限结论、执行结果）一律整条拒绝。
- `sufficient=true`：`body` 非空；`sufficient=false`：`body` 必须为空字符串，可在 suggestions 说明缺什么。
- 标题、结构化动作、批准状态不在本输出里：标题/`actionPayload` 沿用授权来源的服务端权威值，避免模型改标题/改载荷。
- 正文超 2000 字、建议超 3 条/120 字、非法 kind、非 JSON、Markdown 包裹（解析器可宽容剥离）以外的格式问题均整条拒绝，不截断、不部分采用。
- 解析失败只返回安全提示（可改手写稿），不把模型原文/服务商信息带入错误。

## 4. 正文模板（提示词内固定）

```text
奉天承运皇帝，诏曰：
<正文：写明天子要办之事；对象、数量、期限、承办人只抄来源已明确的内容；
不得增加来源没有的赏罚、权限、数字、人名、机构、日期或事实。>
<可写对承办与回报的要求，但不得自行决定执行方式或结果，不得声称已经执行。>
钦此。
```

硬约束：

- **明确数字不得改写**：数字、单位、日期、人名、机构、职责与来源逐字一致；不改写、换算、四舍五入、补默认值；来源有歧义时不要猜，放入 `clarify/source` 建议。
- 来源没有的具体交办、授权、审批或执行结果不得写进正文；拟旨人不因职掌自动获得来源未授予的权力。
- 会议来源只写决议确认稿本身，不引入会议私聊、他人心声或未公开材料；不把会议建议写成已批准。
- 正文只是拟稿：不改世界数值、回合、权限或批准状态，不写「已奉旨」「已办成」。

## 5. 失败与手写稿边界

| 情形 | 行为（由 A 实现；本提案只定边界） |
|---|---|
| 未配置模型/解密异常/调用失败/超时 | 不生成正文、不推进状态；workflow 留在待拟旨/等价可重试状态；**不得**回退 fast、不得自动批准；如实提示可手写或稍后重试 |
| 输出非法/超限/含流程字段 | 整条拒绝，不部分采用、不写入 edict 正文；可重试一次，之后改手写 |
| 授权来源信息不足（无具体交办/来源为空） | 模型应输出 `sufficient=false`；服务端不建正文、不送御览，提示玩家补齐口谕/决议 |
| 无模型/玩家选择手写 | 仍由**有拟旨权的当前拟旨人**手写；同一 workflow、同一授权/版本校验、同一御览/批准/R10/执行/撤销入口；手写稿同样校验长度与非事实/权限边界，不绕过节点 |
| 模型/手写稿与来源数字、权限冲突 | 不得靠模型“修正”；由服务端校验或玩家改稿/重写；旧确认 token 不得确认新稿 |

手写稿不是“调试绕过”：它保留来源、拟旨人、组织版本、稿件版本与经手记录；无模型时仍能走 §2.22 流程，但不会自动执行或自动批准。

## 6. 与现有代码/契约的冲突与待决项（报告给主理）

- **`TASK_KEYS` 尚未注册 `edict_draft`**：当前 `src/ai/runTask.ts` 的 `TASK_KEYS` 只有 parse/report/open_parse/npc_chat/npc_reply/meeting_summary/story_interpret/director；注释明确 `edict_draft` 尚未接通。本 PR 不修改，A 注册后才能实际调用。
- **workflow 状态/列尚未有 `awaiting_drafter`/`edict_body` 等**：当前 schema 只有 `draft/awaiting_review/approved/rejected/withdrawn/voided`；P2 需 A 的迁移（候选 0015）扩状态与正文/版本字段。
- **R10 当前绑定 oracleText/actionPayload**：拟旨正文版本尚未纳入确认/批准快照；A 需把正文 revision/指纹纳入统一 revision 与 token 校验，否则旧 token 可能确认新稿——本提案只指出，不实现。
- **输入/输出字段命名未冻结**：本文是提案；A 若已有契约（如 `edictBody`/`edictRevision` 命名）可在冻结时统一，D 的解析器字段可随契约调整。
- **分流白名单**：简单拨款 fast 的精确判定字段仍待冻结；本任务不判断 routeMode，也不新增 fast 规则。
- **会议来源唯一性/重建**：`resolution_draft` 转 workflow 的幂等、withdrawn/rejected 后重建规则仍待 A/B 契约冻结；本提案只要求“玩家主动交拟旨、默认 drafter”。

## 7. 本 PR 实际交付

- `src/prompts/edict-draft.ts`：输入类型、提示词、正文模板、严格输出 schema 与 `parseEdictDraftOutput`。
- `tests/edict-draft-prompt.test.ts`：口谕/会议来源、信息不足、数字不改写、未授权上下文、非法/超限输出、手写稿提示、流程字段拒绝等合成 fixture。
- 不接路由/API/DB/迁移/workflow/执行器/会议/界面；不注册 taskKey；不改冻结 Python。
