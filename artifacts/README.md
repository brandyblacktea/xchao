# 验收截图

全部在**独立本地库**（`postgres://…@127.0.0.1:5432/…`）上跑，未连生产、未创建 Vercel Preview。
存档由 `scripts/seed-legacy-save.ts` 现造，每轮从干净状态开始。

---

## `p1b2-v2/` —— P1b-2 组织管理（含 R5 部门排序修复）

存档「验收·终」（`--harem --twins`）。12 张，桌面 1440×900 + 手机 390×844。

| 图 | 内容 |
|---|---|
| `A1-page.png` | 角色页整体：分组导航、左栏部门与成员、下方管理面板 |
| `A2-buttons.png` | 部门行的「上移 / 下移」按钮（R5 修复后真实组织节点可排序） |
| `A3-moved.png` | 点上移之后 |
| `A4-after-refresh.png` | 刷新后顺序保持（顺序真的落库，`GET department-order` 可查到 `departmentIds`） |
| `A5-drag.png` | 拖拽拖动同父级部门 |
| `B1-panel.png` | 「组织与职权管理」面板：免职/任职/主职/职权四块 |
| `B2-plan.png` | 待执行方案 1 项 |
| `B3-preview.png` | 核对通过（尚未执行）：分类统计与判定说明 |
| `B4-executed.png` | **已生效**，写明「结束任职 …（人物其余任职保留）」 |
| `B5-refresh.png` | 刷新后：组织版本 2 · 存档版本 12 |
| `C1-mobile.png` | 手机视口，无横向滚动 |
| `C2-mobile-panel.png` | 手机视口下的管理面板 |

## `p2-restore/` —— 归档分片恢复后的页面（审阅 R17-1 修复后）

由 `scripts/check-portrait-restored-page.ts` 生成，**量的是 DOM 与图片自然尺寸**，
不是印象：

```
PASS  恢复档：人物详情里是真实 <img>（不是占位块）
PASS  图片真的加载了（naturalWidth/Height > 0 且 complete）  — 600×900 complete=true
PASS  图片自身就是 2:3（600×900 那一类）  — 600×900 = 0.667
PASS  渲染比例仍是 2:3（没被拉伸）  — aspect=0.667
PASS  alt 里带人物名与标签  — 苏婉诗的立绘（朝服·平静·常态）
PASS  形象管理区存在
PASS  列出两套形象  — 常服|平静|常态删除 | 朝服|平静|常态（当前）删除
PASS  两张缩略图都加载成功  — img=2 loaded=2
PASS  恰好一套标着「当前」  — index=1
PASS  当前标在「朝服」那套上（与源档一致）
10/10 通过
```

> 测试图本身是随机像素，所以截图看起来像彩色噪点——那是**图的内容**，
> 不是占位。判断依据是 `naturalWidth/Height = 600×900` 与 `complete=true`：
> 占位块是 `<div>`，根本没有 natural 尺寸。

## `p2-layout/` —— 立绘布局（审阅 F1 修复后）

由 `scripts/check-portrait-layout.ts` 生成，**量的是数字不是印象**：

```
PASS  F1 桌面：立绘在左、聊天在右（并列）  — imgRight=748 chatLeft=764
PASS  F1 桌面：两栏同顶  — imgTop=155 chatTop=155
PASS  F1 桌面：两栏同高  — imgH=336 chatH=336
PASS  F1 桌面：立绘比例仍是 2:3（0.667）  — aspect=0.667
PASS  F1 桌面：看不见「收起立绘」（窄屏入口不该出现在宽屏）
PASS  F1 手机：无横向溢出  — scrollWidth=390 clientWidth=390
PASS  F1 手机：有「收起立绘」按钮
PASS  F1 手机：收起后主立绘看不见
PASS  F1 手机：收起立绘后聊天面板仍在
PASS  F1 手机：有「展开立绘」按钮
PASS  F1 手机：展开后立绘回来
11/11 通过
```

| 图 | 内容 |
|---|---|
| `01-desktop.png` | 1440×1000：立绘在左、聊天在右，同顶 155px、同高 336px |
| `02-full.png` | 整页（确认没有异常） |
| `03-mobile.png` | 390×844：立绘在上、聊天在下，无横向溢出 |
| `04-collapsed.png` | 点「收起立绘」后：主立绘不可见，聊天面板仍在 |
| `05-expanded.png` | 点「展开立绘」后回来 |

## `p2-portrait2/` —— 立绘（P2 下一期）

存档「立绘验收2」。6 张。**这一轮是修复后复验**：上一轮「切换形象后大立绘不跟着变」已修。

| 图 | 内容 |
|---|---|
| `01-detail.png` | 人物详情左侧显示真实立绘（不是占位符） |
| `02-manager.png` | 形象管理：两张缩略图 +「（当前）」标在「朝服」那张 |
| `03-switched.png` | 点「常服」后：**「（当前）」移过去，上方大立绘同步变成常服** |
| `04-after-refresh.png` | 刷新后仍停在「常服」（持久化） |
| `05-back.png` | 切回「朝服」，大图跟着变回 |
| `06-mobile.png` | 手机 390×844：无横向滚动，缩略图正常 |

---

## 与接口/单测证据的对应

截图只证明界面能走通。**数据层面**的证据在这些地方：

### P1b-2 组织
- `npx tsx scripts/acceptance-p1b2.ts`（13 项，真 HTTP + 独立本地库）：核对零写入、减兼分类、
  顶层带 `seed` → 400、正式动作推进一旬、成行只结束一职、封驳两条都在、历史不删、
  过期 409、同键回放、异载荷 409、**撤销后原键原载荷回放 → voided**、同名岗位歧义、明确组织各投各人。
- `tests/org-dispatch.integration.test.ts`：真 `sim.py event` 的事件投到按组织解析出的在任者；
  首长出缺报 `vacant`；同键同载荷重试走真实路由回放而非 409。
- `tests/org-changes.integration.test.ts`：R1（默认名册不改官职）、R2（映射值可提交）、
  R3（同批微调不丢）、R4（撤销后回放失效）。

### 立绘
- `tests/portrait-core.test.ts`（20 项）：2:3 比例、图片头读宽高、多形象分组、
  手动优先于 AI、缺图占位。
- `tests/portrait.integration.test.ts`（21 项）：真实路由上传/切换/AI 建议/删除、
  横图与方图被拒、同组合不重复、**跨用户拿不到图与字节**、**姓名与稳定 ID 两种键互通**
  （「传上去了却显示不出来」那次事故的回归）。
- `tests/meeting-portrait-strip.test.ts`（5 项）：R15 同人兼任只显示一次、缩略图不写死高度。
