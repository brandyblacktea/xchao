/**
 * 执行回执 → 界面状态（复验 B2）。
 *
 * 问题不是「服务端没识别失效」——apply 早已返回 `voided: true`，
 * 而是**客户端只读 `ok`/`applied`**：拿到 200 就 `phase="applied"`、清空方案、
 * 把旧版本号当成当前版本。玩家看到的是「已生效」，而世界里什么都没有发生。
 *
 * 所以回执的解释抽成纯函数，组件只渲染它：
 *
 * | 回执 | 界面状态 | 方案 | 版本 |
 * |---|---|---|---|
 * | `voided: true` | `voided`（历史记录，附原因） | **保留**，需重新核对 | 用回执里的当前版本刷新 |
 * | `code !== 0` | `error` | 保留 | 不动 |
 * | `applied === false` | `rejected`（判定封驳） | 清空（已入账） | 刷新 |
 * | 其余 | `applied` | 清空 | 刷新 |
 *
 * 关键纪律：**不自动换键重新执行已撤销的操作**。界面只提示下一步（重新核对），
 * 是否再提交由玩家决定；而且重新提交会先经过核对，用的是新键。
 */

export type ReceiptPhase = "applied" | "rejected" | "voided" | "error";

export interface ApplyReceipt {
  ok: boolean;
  code?: number;
  error?: string;
  data?: {
    applied?: boolean;
    verdict?: { 结果: string } | null;
    version?: number;
    orgRevision?: number;
    replayed?: boolean;
    voided?: boolean;
    voidedReason?: string;
    /** 失效时服务端给出的当前值（用于刷新，不用旧回执里的版本号） */
    currentSaveVersion?: number | null;
    currentOrgRevision?: number | null;
    currentTurn?: number | null;
  };
}

export interface ReceiptView {
  phase: ReceiptPhase;
  /** 一句话结论（直接显示） */
  message: string;
  /** 失效或被拒时的原因（无人话则空串） */
  reason: string;
  /** 是否保留待执行方案供玩家重新核对 */
  keepPlan: boolean;
  /** 用哪个存档版本刷新界面（undefined = 不动） */
  saveVersion: number | undefined;
  /** 用哪个组织版本刷新界面（undefined = 不动） */
  orgRevision: number | undefined;
  /** 是否把回执当历史记录展示（不宣称当前生效） */
  historical: boolean;
}

/**
 * 解释一次 apply 的响应。
 *
 * @param res HTTP 状态码（409 要单独提示「重新核对」）
 */
export function interpretApplyReceipt(res: ApplyReceipt, status: number): ReceiptView {
  const d = res.data;
  const nothing = { keepPlan: true, saveVersion: undefined, orgRevision: undefined, historical: false };

  if (!res.ok || !d) {
    return {
      ...nothing,
      phase: "error",
      message: status === 409 ? "版本已变，须重新核对" : "执行失败",
      reason: res.error ?? "",
      historical: false,
    };
  }

  // ① 已撤销 / 已被后续变更取代：旧回执只能当历史看
  if (d.voided) {
    return {
      phase: "voided",
      message: "回执已失效（历史记录）",
      reason: d.voidedReason ?? "这次动作已被撤销，当前状态已不是当时的执行结果。",
      // 方案留着：玩家要能按最新状态重新核对，而不是从头再填一遍
      keepPlan: true,
      saveVersion: typeof d.currentSaveVersion === "number" ? d.currentSaveVersion : undefined,
      orgRevision: typeof d.currentOrgRevision === "number" ? d.currentOrgRevision : undefined,
      historical: true,
    };
  }

  const version = typeof d.version === "number" ? d.version : undefined;
  const orgRevision = typeof d.orgRevision === "number" ? d.orgRevision : undefined;

  if (d.applied === false) {
    return {
      phase: "rejected",
      message: `判定「${d.verdict?.结果 ?? ""}」封驳：本职未行，党争与人物影响已入账。`,
      reason: "",
      // 封驳是已完成的一次判定：后果已入账，方案不能再原样重提
      keepPlan: false,
      saveVersion: version,
      orgRevision,
      historical: false,
    };
  }

  return {
    phase: "applied",
    message: `已生效${d.verdict ? `（判定「${d.verdict.结果}」）` : ""}。`,
    reason: "",
    keepPlan: false,
    saveVersion: version,
    orgRevision,
    historical: false,
  };
}

/** 失效后能不能直接再点「执行」：必须先重新核对（版本已刷新、方案已被回执标为过期）。 */
export function canExecuteAfterVoided(view: ReceiptView): boolean {
  return view.phase !== "voided";
}
