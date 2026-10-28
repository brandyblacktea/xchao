/**
 * 变更分类（P1b-2 工单 §5）。
 *
 * **分类按字段，不由 AI 按「幅度」判断**——这是工单的硬要求，也是这层存在的全部意义。
 * SPEC §2.21.3 已经把「哪些字段算实质、哪些算微调」定死了，这里只是把它代码化。
 *
 * 五类：
 * | 分类 | 是否掷骰 | 是否推进 |
 * |---|---|---|
 * | tech-mapping        | 否 | 否 |
 * | authority-substantive | **是**（DC14） | 是 |
 * | position-change     | **是**（任免规则） | 是 |
 * | authority-tweak     | 否 | 否 |
 * | structural-undefined | 不执行，只留草稿 | 否 |
 */

/** 变更操作。全部是结构化字段，不接受任意 argv/shell/JSON 路径。 */
export type ChangeOp =
  | { op: "enable-org-ext" }
  | {
      op: "set-authority";
      field: AuthorityField;
      /**
       * `route.*` 字段用 `{kind, value}` 指明改哪一类事；
       * 其余字段直接给值。**不接受任意 JSON 路径**（工单 §4）。
       */
      value: string | string[] | number | { kind: string; value: string | string[] | number };
    }
  | { op: "change-primary"; characterId: string; appointmentId: string }
  | { op: "assign"; characterId: string; positionId: string; startTurn?: number }
  | {
      op: "unassign";
      appointmentId: string;
      endTurn?: number;
      /** 交接对象（另一个人物 ID）。该人还有未执行事项而没给接班时，整批拒绝。 */
      handoverTo?: string;
    }
  | { op: "rename-unit"; unitId: string; name: string }
  | { op: "reparent-unit"; unitId: string; parentId: string | null }
  | { op: "archive-unit"; unitId: string; handover?: string }
  | { op: "add-unit"; name: string; parentId: string | null; kind?: string }
  | { op: "add-position"; unitId: string; name: string }
  | { op: "grant"; subjectType: "character" | "position"; subjectId: string; powerId: string }
  | { op: "revoke-grant"; grantId: string };

/** SPEC §2.21.3 列的职权字段（`route.*` 与 `roster[].fen` 另处理）。 */
export type AuthorityField =
  // 实质性
  | "piao_posts"
  | "unit_heads"
  | "nobot_posts"
  | "route.lead"
  | "duty_allow"
  | "duty_item"
  | "duty_xun_org"
  | "duty_month"
  | "duty_tc_floor"
  | "duty_per_xun"
  // 微调
  | "route.co"
  | "route.lvl"
  | "route.up"
  | "roster.fen"
  | "liuzhong_turns"
  | "zou_stall_turns"
  | "zou_due"
  | "zou_per_xun"
  | "zou_merge"
  | "hui_max"
  | "hui_turns"
  | "dedup_turns"
  | "skip_if_edict";

export type ChangeClass =
  | "tech-mapping"
  | "authority-substantive"
  | "position-change"
  | "authority-tweak"
  | "structural-undefined";

/** 实质性字段（SPEC §2.21.3 上半段，逐字对应）。 */
const SUBSTANTIVE_FIELDS = new Set<AuthorityField>([
  "piao_posts",
  "unit_heads",
  "nobot_posts",
  "route.lead",
  "duty_allow",
  "duty_item",
  "duty_xun_org",
  "duty_month",
  "duty_tc_floor",
  "duty_per_xun",
]);

/** 微调字段（SPEC §2.21.3 下半段）。 */
const TWEAK_FIELDS = new Set<AuthorityField>([
  "route.co",
  "route.lvl",
  "route.up",
  "roster.fen",
  "liuzhong_turns",
  "zou_stall_turns",
  "zou_due",
  "zou_per_xun",
  "zou_merge",
  "hui_max",
  "hui_turns",
  "dedup_turns",
  "skip_if_edict",
]);

/** 单条操作的分类结果。 */
export interface ClassifiedOp {
  op: ChangeOp;
  cls: ChangeClass;
  /** 人话说明（给核对界面） */
  note: string;
  /** 是否要掷骰 */
  dice: boolean;
  /** 是否推进一旬 */
  advance: boolean;
}

export class UnknownOpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnknownOpError";
  }
}

/**
 * 分类的上下文：只看「字段与行为」不够时，需要看当前组织状态。
 *
 * 只有 `assign`/`unassign` 用它——它们要判断是「兼任/减兼」还是「完全换岗/去职」，
 * 而这件事取决于此人**当前还有没有别的在任**。分类结论仍由规则给出（§2.21.3
 * 「完全换岗位本就是任免」），不是按幅度拍脑袋。
 */
export interface ClassifyContext {
  /** 当前扩展；未启用时为 null（此时只可能有 enable-org-ext） */
  ext?: OrgExtLike | null;
  turn?: number;
}

/** 只读用到的字段，避免与 `schema.ts` 循环引用。 */
interface OrgExtLike {
  appointments: { id: string; characterId: string; positionId: string; status: string;
    startTurn: number; endTurn?: number | null }[];
  positions: { id: string; unitId: string; name: string; maxHolders?: number }[];
  units: { id: string; name: string }[];
}

function inForce(a: OrgExtLike["appointments"][number], turn: number): boolean {
  return a.status === "active" && a.startTurn <= turn
    && (a.endTurn === null || a.endTurn === undefined || turn < a.endTurn);
}

/**
 * 给一条操作分类。
 *
 * 未知 op 直接抛 `UnknownOpError`——工单 §4：「未知操作拒绝」。
 * 不要给它一个默认分类，那会让未实现的操作悄悄执行。
 *
 * @param ctx 组织现状。不给时按「无上下文」处理：`assign`/`unassign` 一律留草稿
 *   （宁可不能执行，也不能在没有现状的情况下当成免费改动放行）。
 */
export function classifyOp(op: ChangeOp, ctx: ClassifyContext = {}): ClassifiedOp {
  const ext = ctx.ext ?? null;
  const turn = ctx.turn ?? 0;
  switch (op.op) {
    case "enable-org-ext":
      return {
        op,
        cls: "tech-mapping",
        note: "首次技术启用：只保存等价扩展与兼容投影，不增任职/权力/额度",
        dice: false,
        advance: false,
      };

    case "set-authority": {
      const field = op.field;
      if (SUBSTANTIVE_FIELDS.has(field)) {
        return {
          op,
          cls: "authority-substantive",
          note: `实质职权变更（${field}）：DC14 判定，党争≥60 时 +1`,
          dice: true,
          advance: true,
        };
      }
      if (TWEAK_FIELDS.has(field)) {
        return {
          op,
          cls: "authority-tweak",
          note: `微调（${field}）：不掷骰、不推进，记出处可撤销`,
          dice: false,
          advance: false,
        };
      }
      throw new UnknownOpError(`未知的职权字段：${field}`);
    }

    case "change-primary":
      // 换主职 = 改「哪一职用于兼容投影」，不改变任何任职本身，也不动权。
      // 工单 §6 要求「明确主职变更」；它本身不是实质职权变更。
      return {
        op,
        cls: "authority-tweak",
        note: "改兼容投影的主职（不改任职、不改权力）",
        dice: false,
        advance: false,
      };

    case "assign": {
      // 新增任职。工单 §5 的分类表：「完全换岗位」接现有任免规则。
      // 判据不看幅度，看**现状**：此人已有在任岗位 → 兼任（结构性，不掷骰）；
      // 此人没有在任岗位（新任一职）→ 这就是「任」，按 `do_renmian` 判定。
      // 没有现状上下文时一律留草稿——宁可不能执行，也不当成免费改动放行。
      if (!ext) {
        return {
          op,
          cls: "structural-undefined",
          note: "新增任职：缺组织现状，无法判断是兼任还是新任；留草稿",
          dice: false,
          advance: false,
        };
      }
      const ch = ext.appointments.filter((a) => a.characterId === op.characterId && inForce(a, turn));
      if (ch.length > 0) {
        return {
          op,
          cls: "authority-tweak",
          note: `兼任：此人已有 ${ch.length} 项在任，新增一项不改原有任职与职权`,
          dice: false,
          advance: false,
        };
      }
      return {
        op,
        cls: "position-change",
        note: "新任：接任免规则（DC14，党争≥60 时 +1），成败后才写入任职",
        dice: true,
        advance: true,
      };
    }

    case "unassign": {
      // 免去某项任职。同理：**还有别的在任** → 减兼（结构性，不掷骰）；
      // 这是此人唯一在任 → 去职，按任免的「免」判定（忠 −20、其派 −5）。
      if (!ext) {
        return {
          op,
          cls: "structural-undefined",
          note: "免去任职：缺组织现状，无法判断是减兼还是去职；留草稿",
          dice: false,
          advance: false,
        };
      }
      const target = ext.appointments.find((a) => a.id === op.appointmentId);
      if (!target) {
        return {
          op,
          cls: "structural-undefined",
          note: `任职 ${op.appointmentId} 不存在；留草稿`,
          dice: false,
          advance: false,
        };
      }
      const rest = ext.appointments.filter(
        (a) => a.characterId === target.characterId && a.id !== target.id && inForce(a, turn),
      );
      if (rest.length > 0) {
        return {
          op,
          cls: "authority-tweak",
          note: `减兼：免去此项后仍有 ${rest.length} 项在任，人物、其余任职与个人授权保留`,
          dice: false,
          advance: false,
        };
      }
      return {
        op,
        cls: "position-change",
        note: "去职：这是此人唯一在任，接任免「免」规则（DC14），成败后才写",
        dice: true,
        advance: true,
      };
    }

    case "rename-unit":
    case "reparent-unit":
      // SPEC §2.21.3 没把改名/改层级列入已定规则。
      // 工单 §6 明写：「改层级若改变可办范围、首长或路由，须作为正式业务差异处理，
      // 不能按『文字整理』放行」——所以默认归为未定，留草稿。
      return {
        op,
        cls: "structural-undefined",
        note: "改名/改层级：未定规则；若改变可办范围/首长/路由须转正式差异，不能按文字整理放行",
        dice: false,
        advance: false,
      };

    case "archive-unit":
      return {
        op,
        cls: "structural-undefined",
        note: "撤编：须先列出人员/岗位/首长/路由/授权/在办的去向；未处理不能执行",
        dice: false,
        advance: false,
      };

    case "add-unit":
    case "add-position":
      return {
        op,
        cls: "structural-undefined",
        note: "增设空组织/空岗位：不涉及人员与权力，但也没有对应的判定规则；留草稿",
        dice: false,
        advance: false,
      };

    case "grant":
      return {
        op,
        cls: "structural-undefined",
        note: "新增授权：须有依据、来源与明确范围；无规则映射则留草稿",
        dice: false,
        advance: false,
      };

    case "revoke-grant":
      return {
        op,
        cls: "structural-undefined",
        note: "撤权：须记录依据；未定规则则留草稿",
        dice: false,
        advance: false,
      };

    default: {
      // 穷尽性检查：新增了 op 却忘了分类，这里会编译报错
      const never: never = op;
      throw new UnknownOpError(`未知操作：${JSON.stringify(never)}`);
    }
  }
}

/** 分类会随组织现状改变的操作：只有这两类。其余操作的分类是纯字段判断。 */
export const CONTEXT_DEPENDENT_OPS: ReadonlySet<ChangeOp["op"]> = new Set(["assign", "unassign"]);

/**
 * 一批操作的分类汇总。 */
export interface BatchClassification {
  ops: ClassifiedOp[];
  /** 整批是否需要掷骰（有一条实质就算） */
  dice: boolean;
  /** 整批是否推进（同上） */
  advance: boolean;
  /** 是否有不可执行的项 */
  blocked: boolean;
  /** 分类计数，给核对界面显示 */
  counts: Record<ChangeClass, number>;
}

/**
 * 给一批操作分类。
 *
 * 工单 §5 末段：「同一批变更涉及多个动作时，必须在核对阶段展示动作边界及执行顺序…
 * **不得通过拆请求或先改名/层级来绕开实质职权判定**」。
 * 所以整批的 `dice` 是「或」——只要有一条实质，整批按实质处理。
 */
export function classifyBatch(ops: ChangeOp[], ctx: ClassifyContext = {}): BatchClassification {
  const classified = ops.map((o) => classifyOp(o, ctx));
  const counts: Record<ChangeClass, number> = {
    "tech-mapping": 0,
    "authority-substantive": 0,
    "position-change": 0,
    "authority-tweak": 0,
    "structural-undefined": 0,
  };
  for (const c of classified) counts[c.cls] += 1;

  return {
    ops: classified,
    dice: classified.some((c) => c.dice),
    advance: classified.some((c) => c.advance),
    // 有一条未定就整批不可执行（否则等于用已定部分掩护未定部分）
    blocked: classified.some((c) => c.cls === "structural-undefined"),
    counts,
  };
}

/**
 * 某条「新增任职」是否其实是「完全换岗位」（该走任免判定）。
 *
 * 判据（不含猜测）：目标岗位当前有一位在任者，且新任职是**顶替**他
 * （而非在空岗或已有他人的岗位上加一个兼任）。
 *
 * 返回 true 时调用方应把它改判为 `position-change`；这里只做判定，不改分类。
 */
export function requiresPositionChange(
  op: Extract<ChangeOp, { op: "assign" }>,
  currentHolders: string[],
  maxHolders: number,
): boolean {
  if (currentHolders.length === 0) return false; // 空岗：兼任/补位，不是顶替
  if (currentHolders.length < maxHolders) return false; // 还没满员：加人，不是顶替
  return true;
}
