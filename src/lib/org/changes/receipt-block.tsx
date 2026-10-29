/**
 * 执行回执在界面上的呈现（复验 B2）。
 *
 * 从 `org-panel.tsx` 里抽出来的原因：**这段文案本身是要验的对象**。
 * 原来的缺陷是「服务端说已撤销、页面说已生效」，所以「页面上到底印哪句话」
 * 必须能单独渲染、单独断言，而不是只能靠点浏览器看。
 *
 * 这里只接 `interpretApplyReceipt()` 判出来的结果，不自己判断状态——
 * 判断只有一处（`receipt-view.ts`），否则又会出现「两处口径不一致」。
 */

/** 回执里界面要用的部分（比 `ApplyReceipt["data"]` 宽，兼容旧回执）。 */
export interface ReceiptData {
  kind?: string;
  applied?: boolean;
  verdict?: { 结果: string } | null;
  notes?: string[];
  replayed?: boolean;
  voided?: boolean;
  voidedReason?: string;
  handover?: {
    leaving: { engineName: string }[];
    handoverTo: string | null;
    movedTasks: string[];
    vacatedTasks?: string[];
    tasks?: { id: string; title: string }[];
  };
}

/**
 * 回执结论那一句。
 *
 * 三种状态必须**互相排斥**：已撤销的不能同时说「已生效」。
 * 这是 B2 的核心，所以拆成纯函数便于断言。
 */
export function receiptHeadline(result: ReceiptData): string {
  if (result.voided) {
    return "该回执已失效：这次动作已被撤销，下面只是历史记录，不代表当前已生效。";
  }
  if (result.applied === false) {
    return `判定「${result.verdict?.结果 ?? ""}」封驳：本职未行，党争与人物影响已入账。`;
  }
  return `已生效${result.verdict ? `（判定「${result.verdict.结果}」）` : ""}。`;
}

/** 结尾的下一步提示。失效时必须引导重新核对，而不是「刷新页面」。 */
export function receiptFootnote(result: ReceiptData): string {
  return result.voided
    ? "当前状态与版本已刷新；请重新核对后再执行。"
    : "刷新页面可看到最新任职与权限。";
}

export function ReceiptBlock({ result }: { result: ReceiptData }) {
  const historical = Boolean(result.voided);
  return (
    <div className="mt-3 border border-[var(--color-gold)]/40 p-3 text-sm">
      <p>{receiptHeadline(result)}</p>
      {historical && (
        <p className="mt-1 text-xs">
          {result.voidedReason ?? "这次动作已被撤销。"}
          待执行方案已保留：按最新版本重新核对后，再决定是否重新提交。
        </p>
      )}
      {result.handover && !historical && result.handover.movedTasks.length > 0 && (
        <p className="text-xs">在办已转给 {result.handover.handoverTo}：{result.handover.movedTasks.join("、")}</p>
      )}
      {result.handover && !historical && (result.handover.vacatedTasks?.length ?? 0) > 0 && (
        <p className="text-xs">
          无人接的在办已挂待圣裁：{result.handover.vacatedTasks!.join("、")}（可在起居注与待圣裁里看到）
        </p>
      )}
      {result.notes && result.notes.length > 0 && (
        <ul className="mt-1 list-disc pl-5 text-xs text-[var(--color-ink-soft)]">
          {result.notes.map((n) => <li key={n}>{n}</li>)}
        </ul>
      )}
      <p className="mt-1 text-xs text-[var(--color-ink-soft)]">{receiptFootnote(result)}</p>
    </div>
  );
}
