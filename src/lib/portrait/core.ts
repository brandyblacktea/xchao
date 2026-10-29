/**
 * 立绘（SPEC §3.9、「计划末尾追加 · R15」）。
 *
 * 三条硬约束，都写在这个文件里（改规则只改一处）：
 *
 * 1. **比例宽:高 = 2:3**（即高:宽 = 3:2）。SPEC §3.9 明写「比例只定义一处」，
 *    所以它是常量 + 校验函数，不是散在各个组件里的 className。
 * 2. **多套形象按「服装 × 表情 × 状态」组织**。三者都是自由标签，不做枚举——
 *    剧本里的人穿什么、什么表情，不是本模块能预知的。
 * 3. **缺图用姓名占位，绝不假称已换装**。`pickPortrait` 找不到就返回 null，
 *    由调用方显示占位；这里不返回「最接近的那张」。
 *
 * 立绘与角色、存档关联；文件访问沿用业务鉴权（见 `src/app/api/saves/[id]/portraits`）。
 */

/** 立绘的宽高比（宽 : 高）。SPEC §3.9：竖向立绘，2:3。 */
export const PORTRAIT_ASPECT = { width: 2, height: 3 } as const;

/** CSS `aspect-ratio` 值，供成员卡与详情共用。 */
export const PORTRAIT_ASPECT_CSS = `${PORTRAIT_ASPECT.width} / ${PORTRAIT_ASPECT.height}`;

/** 容差：像素尺寸与 2:3 的相对偏差在这个范围内即视为合规（换算是整数，必然有零头）。 */
export const ASPECT_TOLERANCE = 0.02;

/**
 * 把 2% 相对容差换算成整数比较用的乘数（审阅 R17-7）。
 *
 * `|w/h − 2/3| / (2/3) ≤ 0.02`，其中 `0.02 = 1/50`，整理得
 * `50·|3w − 2h| ≤ 2h`。尺寸是整数（PNG/JPEG/WebP 头里读出来就是整数），
 * 所以两边都用这个等价的整数判据，边界（恰好 2%）含等号、也没有浮点误差。
 *
 * 0008 迁移里的 `portrait_ratio_ok(width, height)` 用同一判据；本文件与
 * `tests/migration-portrait-ratio.test.ts` 逐点比对两者，防一边改了另一边没改。
 */
const EXACT_TOLERANCE_SCALE = 1 / (2 * ASPECT_TOLERANCE); // 0.02 → 25
const EXACT_INTEGER_CHECK = Number.isInteger(EXACT_TOLERANCE_SCALE) && EXACT_TOLERANCE_SCALE > 0;
const ASPECT_W = BigInt(PORTRAIT_ASPECT.width);
const ASPECT_H = BigInt(PORTRAIT_ASPECT.height);

export interface PortraitSize {
  width: number;
  height: number;
}

/**
 * 尺寸是否符合 2:3。
 *
 * 用途有三处，都是同一判据：
 * - 上传时拒绝明显不是竖向的图（横图裁成 2:3 会把人脸切掉）；
 * - 渲染时给 `width/height` 属性，避免加载时跳版；
 * - 0008 迁移的冲突组排序与只读预演/重算入口（见 `scripts/`）。
 *
 * 容忍 `ASPECT_TOLERANCE`（2%，边界含等号）：1920×2880 正好，1024×1536 也正好；
 * 600×910 在容差内合法，600×1000（偏差 10%）必须被拒。
 *
 * 整形尺寸走精确的整数比较：`|B·w − A·h| / (A·h) ≤ 1/(2·scale)`
 * ⇔ `2·scale·|B·w − A·h| ≤ A·h`（A=2、B=3、scale=25）。
 * 204×300 与 196×300 都**恰好**落在 2% 边界上，浮点除法会把其中一侧判成越界，
 * 整数比较不会。非整数/超大非安全整数退回浮点公式（图片尺寸实际到不了那里）。
 */
export function isPortraitRatio(size: PortraitSize): boolean {
  if (!Number.isFinite(size.width) || !Number.isFinite(size.height)) return false;
  if (size.width <= 0 || size.height <= 0) return false;
  if (EXACT_INTEGER_CHECK && Number.isSafeInteger(size.width) && Number.isSafeInteger(size.height)) {
    const width = BigInt(size.width);
    const height = BigInt(size.height);
    const diff = ASPECT_H * width - ASPECT_W * height;
    const magnitude = diff < 0n ? -diff : diff;
    return 2n * BigInt(EXACT_TOLERANCE_SCALE) * magnitude <= ASPECT_W * height;
  }
  const actual = size.width / size.height;
  const target = PORTRAIT_ASPECT.width / PORTRAIT_ASPECT.height;
  return Math.abs(actual - target) / target <= ASPECT_TOLERANCE;
}

/** 一套形象。 */
export interface PortraitRow {
  id: string;
  saveId: string;
  /** 规范化身份（唯一性以它为准）：有 org_ext 时是稳定 ID，旧档是姓名 */
  characterId: string;
  /** 原始写法（姓名或稳定 ID），只作追溯，不参与唯一性 */
  characterKey: string;
  /** 服装：如「朝服」「常服」「甲胄」 */
  outfit: string;
  /** 表情：如「平静」「含笑」「愠怒」 */
  expression: string;
  /** 状态：如「常态」「负伤」「孕中」 */
  state: string;
  /** 存储路径（本应用自己的 blob 表里，不是外链） */
  path: string;
  width: number;
  height: number;
  /** 是否当前选中（同一角色同一时刻至多一条） */
  selected: boolean;
  /** 玩家手动选的优先于 AI 建议的（SPEC §3.9「手动切换具有优先权」） */
  source: "manual" | "ai" | "upload";
  /** 迁移 0008 的冲突保全标记；旧数据/测试可缺省为 active */
  status?: "active" | "duplicate";
  /** 重复行指向同组保留行；active 行为 null */
  duplicateOf?: string | null;
  duplicateReason?: string | null;
  createdAt: string;
}

/** 人物形象库 + 当前选中项。 */
export interface PortraitLibrary {
  characterKey: string;
  /** 当前选中的那一套；没有可用图时为 null（界面显示姓名占位） */
  current: PortraitRow | null;
  /** 全部可用形象（按服装/表情/状态分组显示） */
  all: PortraitRow[];
  /** 缺图原因：没有图 / 选中的图丢了 / 尺寸不合规 */
  missingReason?: string;
}

/**
 * 从一堆形象里挑出「当前该显示哪一张」。
 *
 * 规则（SPEC §3.9）：
 * 1. **手动选的优先**：同一角色若有 `source === "manual"` 且 `selected` 的，就用它，
 *    不让 AI 建议覆盖（「手动切换具有优先权，不得被先前发起、晚到的 AI 切换覆盖」）。
 * 2. 否则用 `selected` 的那一条（可能是 AI 选的）。
 * 3. 都没有 → **返回 null**，不猜「最接近的那张」。占位由界面负责。
 *
 * 尺寸不合规的图**不参与选择**：与其显示一张被拉变形的图，不如显示姓名占位。
 */
export function pickPortrait(rows: PortraitRow[]): PortraitRow | null {
  const usable = rows.filter((r) => isPortraitRatio(r));
  if (usable.length === 0) return null;
  const manual = usable.find((r) => r.selected && r.source === "manual");
  if (manual) return manual;
  return usable.find((r) => r.selected) ?? null;
}

/** 形象库视图：把当前选中与全部可用图一起交出去，并把「为什么没有图」说清。 */
export function buildPortraitLibrary(characterKey: string, rows: PortraitRow[]): PortraitLibrary {
  const mine = rows.filter((r) => r.characterKey === characterKey);
  const all = mine.filter((r) => isPortraitRatio(r));
  const current = pickPortrait(mine);
  if (current) return { characterKey, current, all };
  const reason = mine.length === 0
    ? "这个人还没有形象，显示姓名占位"
    : mine.every((r) => !isPortraitRatio(r))
      ? "已有图尺寸不符合 2:3，已挡住不显示（避免拉变形）"
      : "还没有选中任何一套形象，显示姓名占位";
  return { characterKey, current: null, all, missingReason: reason };
}

/**
 * 「服装 × 表情 × 状态」的组合键。用于分组显示与去重：
 * 同一个角色不该有两张完全同标签的图（否则玩家分不清哪张是哪张）。
 */
export function portraitKey(portrait: Pick<PortraitRow, "outfit" | "expression" | "state">): string {
  return `${portrait.outfit}|${portrait.expression}|${portrait.state}`;
}

/** 缺图时的占位文字：用姓名首字，不编造图片。 */
export function placeholderText(name: string): string {
  const trimmed = (name ?? "").trim();
  return trimmed.length > 0 ? trimmed.slice(0, 1) : "？";
}
