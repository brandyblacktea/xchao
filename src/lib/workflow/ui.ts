/**
 * 「传口谕」界面的纯逻辑（C⑩）。
 *
 * 与后端状态机（T07 切片一）对应：
 * draft ──修改送审──► awaiting_review ──驳回──► rejected
 *   └────────撤回────────────┘
 * C⑩ 本无批准；T07 R10 起 approve 仅能在「预览拟执行 → 显式确认」后出现，
 * 且必须带 confirmation token。界面仍不出现「御览通过」这类误导文案。
 */

export const WORKFLOW_TITLE_MAX = 80;
export const WORKFLOW_ORACLE_TEXT_MAX = 1000;

export type WorkflowDraftStatus = "draft" | "awaiting_review" | "approved" | "rejected" | "withdrawn";

export const WORKFLOW_STATUS_LABEL: Record<string, string> = {
  draft: "草稿",
  awaiting_review: "待御览",
  approved: "已御览",
  rejected: "已驳回",
  withdrawn: "已撤回",
  voided: "已作废",
};

export function workflowStatusLabel(status: string): string {
  return WORKFLOW_STATUS_LABEL[status] ?? status;
}

export interface DraftActions {
  canEdit: boolean;
  canWithdraw: boolean;
  canReject: boolean;
}

/** 某状态下可用的操作；approved/withdrawn 没有任何操作。 */
export function draftActions(status: string): DraftActions {
  const editable = status === "draft" || status === "awaiting_review";
  return {
    canEdit: editable,
    canWithdraw: editable,
    canReject: status === "awaiting_review",
  };
}

export function titleValidationError(title: string): string | null {
  if (title.trim().length === 0) return "标题不能为空";
  if (title.length > WORKFLOW_TITLE_MAX) return `标题最多 ${WORKFLOW_TITLE_MAX} 字`;
  return null;
}

export function oracleValidationError(text: string): string | null {
  if (text.trim().length === 0) return "口谕原文不能为空";
  if (text.length > WORKFLOW_ORACLE_TEXT_MAX) return `口谕原文最多 ${WORKFLOW_ORACLE_TEXT_MAX} 字`;
  return null;
}

/** 驳回请求体：只允许 reject；类型层面就没有 approve。 */
export function rejectReviewBody(expectedRevision: number): { expectedRevision: number; action: "reject" } {
  return { expectedRevision, action: "reject" };
}

export interface WorkflowFailureInfo {
  kind: "conflict" | "not_configured" | "retryable" | "message";
  message: string;
  settingsPath?: string;
  reload?: boolean;
}

function reasonOf(body: { data?: unknown; details?: unknown } | null): string | null {
  for (const source of [body?.data, body?.details]) {
    if (source && typeof source === "object" && "reason" in source) {
      const reason = (source as { reason?: unknown }).reason;
      if (typeof reason === "string") return reason;
    }
  }
  return null;
}

/**
 * 把写接口失败映射成界面提示：
 * - 409（含 REVISION_CONFLICT）→「草稿已更新，请刷新」并重新载入；
 * - 503 code=4 且 reason=not_configured → 指向「设置 → 模型」；
 * - 其余 503 → 可重试；
 * - 400 → 按 message 显示；网络错误也按可重试处理。
 */
export function describeWorkflowFailure(
  status: number,
  body: { ok?: boolean; code?: number; error?: string; data?: unknown; details?: unknown } | null,
  network = false,
): WorkflowFailureInfo {
  const message = body?.error?.trim() || "";
  if (network || status === 0) {
    return { kind: "retryable", message: message || "网络异常，请重试" };
  }
  if (status === 409) {
    return { kind: "conflict", message: "草稿已更新，请刷新", reload: true };
  }
  if (status === 503) {
    if (body?.code === 4 && reasonOf(body) === "not_configured") {
      return {
        kind: "not_configured",
        message: message || "未配置「传口谕」模型，请前往「设置 → 模型」配置后再试。",
        settingsPath: "/settings/llm",
      };
    }
    return { kind: "retryable", message: message || "服务暂时不可用，请重试" };
  }
  if (status === 400) {
    const dataObj = body?.data as Record<string, unknown> | undefined;
    if (
      dataObj?.errorCode === "PAYLOAD_INVALID" &&
      typeof dataObj.reason === "string" &&
      dataObj.reason.trim()
    ) {
      return { kind: "message", message: dataObj.reason.trim() };
    }
    return { kind: "message", message: message || "请求不合法" };
  }
  return { kind: "message", message: message || "操作失败" };
}

/** 开放旨意原语转换为人话（调某项/多旬事项/长期政令/人事好恶/纯礼仪） */
export function formatOpenOpHuman(op: Record<string, unknown>): string {
  const opType = String(op.op ?? "");
  const tier = typeof op.tier === "string" && op.tier ? `（${op.tier}）` : "";
  switch (opType) {
    case "adj": {
      const key = typeof op.key === "string" ? ` · ${op.key}` : "";
      const dir = typeof op.dir === "string" ? ` ${op.dir}` : "";
      return `调某项${key}${dir}${tier}`;
    }
    case "project": {
      const name = typeof op.name === "string" ? ` · ${op.name}` : "";
      const kind = typeof op.kind === "string" && op.kind !== "工程" ? ` · ${op.kind}` : "";
      return `多旬事项${name}${kind}${tier}`;
    }
    case "decree": {
      const name = typeof op.name === "string" ? ` · ${op.name}` : "";
      return `长期政令${name}${tier}`;
    }
    case "favor": {
      const who = typeof op.who === "string" ? ` · ${op.who}` : "";
      const dir = typeof op.dir === "string" ? ` ${op.dir}` : "";
      return `人事好恶${who}${dir}${tier}`;
    }
    case "story": {
      return `纯礼仪${tier}`;
    }
    case "spend": {
      const src = typeof op.src === "string" ? ` · ${op.src}` : "";
      return `支出${src}${tier}`;
    }
    default:
      return `${opType || "原语"}${tier}`;
  }
}

/** 执行结果文案：pendingNotice 存在时提示圣裁，否则已办结 */
export function executionSuccessNotice(pendingNotice?: string | null): string {
  if (pendingNotice) {
    return `已受理，${pendingNotice}：世界已写入，后续由圣裁决定`;
  }
  return "已办结";
}

export function describeExecutionResult(execution?: { pendingNotice?: string | null } | null): string {
  return executionSuccessNotice(execution?.pendingNotice);
}

/** 草稿批准状态说明文案（R2）：未执行时显示“已御览，尚未执行”，已执行显示“已执行（存档版本 <version>）” */
export function approvedDraftNotice(draft: { executed?: boolean; executedVersion?: number | null }): string {
  if (draft.executed) {
    return `已执行（存档版本 ${draft.executedVersion ?? "-"}）`;
  }
  return "已御览，尚未执行";
}

/**
 * 谕旨无方案说明文案（C⑮）：
 * 当草稿为待御览/草稿，且 proposalKind===null、无 rejectReason、needsActor 为 false、executed 为 false 时展示。
 */
export const NO_PROPOSAL_HINT =
  "这条谕旨暂时没有形成系统可执行的方案（多半是内容较笼统，或不属于系统目前能办理的事项）。可以点“撤回”，把决议写得具体些后重新成旨；也可以直接在回合里下旨办理。";

export function isNoProposalDraft(draft: {
  status: string;
  proposalKind?: string | null;
  rejectReason?: string | null;
  needsActor?: boolean;
  executed?: boolean;
}): boolean {
  return (
    (draft.status === "draft" || draft.status === "awaiting_review") &&
    draft.proposalKind === null &&
    (!draft.rejectReason || !draft.rejectReason.trim()) &&
    draft.needsActor === false &&
    draft.executed === false
  );
}

import { findOrgModuleByVerb, getOrgModule, listOrgModules } from "@/lib/org-ops/registry";
import type { WorkflowPayloadPreview } from "./client";

export interface OrgPreviewDescription {
  title: string;
  lines: string[];
  hostLine?: string;
  cosignLine?: string;
  trialLine: string;
  trialTone: "ok" | "refused" | "unverified";
  notes: string[];
  undoBlocked: boolean;
  canApprove: boolean;
}

/**
 * 组织经营预览描述纯函数（SPEC §4.14 与委员会裁决 2026-11-08）。
 *
 * 契约：
 * 1. 纯展示逻辑，无副作用，不依赖网络；
 * 2. 组织名与操作名通过登记表模块动态解析，绝不写死组织名分支；
 * 3. 输出标准化形状供前端组件渲染。
 */
export function describeOrgPreview(
  preview: WorkflowPayloadPreview & {
    trialRun?: {
      ok: boolean;
      rc?: number;
      text: string;
      host?: string | null;
      cosigner?: string | null;
      unreachable?: boolean;
      unverified?: boolean;
      error?: string | null;
      undoBlocked?: boolean;
    };
    undoBlocked?: boolean;
    host?: string | null;
    cosigner?: string | null;
  },
  proposal?: {
    org?: string;
    op?: string;
    [key: string]: unknown;
  } | null,
): OrgPreviewDescription {
  // 1. 标题按登记表解析
  let title = "组织经营";
  const orgKey = proposal?.org;
  const opKey = proposal?.op;
  if (orgKey) {
    const mod = getOrgModule(orgKey);
    const orgName = mod?.name ?? orgKey;
    const opDef = opKey ? mod?.ops.find((o) => o.key === opKey) : undefined;
    const opLabel = opDef?.label ?? opKey ?? "";
    title = opLabel ? `${orgName}·${opLabel}` : orgName;
  } else if (preview.argv && preview.argv.length >= 2 && preview.argv[0]) {
    const verb = preview.argv[0];
    const opArg = preview.argv[1];
    const mod = findOrgModuleByVerb(verb);
    if (mod) {
      const orgName = mod.name ?? mod.id;
      const opDef = mod.ops.find((o) => o.key === opArg);
      const opLabel = opDef?.label ?? opArg;
      title = `${orgName}·${opLabel}`;
    }
  } else if (preview.text) {
    for (const mod of listOrgModules()) {
      const orgName = mod.name ?? mod.id;
      for (const op of mod.ops) {
        if (
          preview.text.startsWith(`${orgName}${op.label}：`) ||
          preview.text.startsWith(`${orgName}·${op.label}：`) ||
          preview.text.startsWith(`${orgName}·${op.label}`)
        ) {
          title = `${orgName}·${op.label}`;
          break;
        }
      }
      if (title !== "组织经营") break;
    }
  }

  // 2. 事项（逐项数额，不省略）
  const lines = preview.text
    ? preview.text
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  // 3. 主办人（没有则不显示，不猜）
  const rawHost = preview.trialRun?.host ?? preview.host;
  const hostLine =
    rawHost && typeof rawHost === "string" && rawHost.trim().length > 0
      ? `主办：${rawHost.trim()}`
      : undefined;

  // 4. 加签人（有才显示）
  const rawCosigner = preview.trialRun?.cosigner ?? preview.cosigner;
  const cosignLine =
    rawCosigner && typeof rawCosigner === "string" && rawCosigner.trim().length > 0
      ? rawCosigner.trim().includes("加签")
        ? rawCosigner.trim()
        : `须总裁加签：${rawCosigner.trim()}`
      : undefined;

  // 5. 试跑状态与文案
  const trialRun = preview.trialRun;
  let trialTone: "ok" | "refused" | "unverified" = "ok";
  let trialLine = "";

  if (trialRun) {
    if (trialRun.unreachable || trialRun.unverified || preview.unverified) {
      trialTone = "unverified";
      trialLine = trialRun.text || "引擎不可达，未经引擎核对";
    } else if (trialRun.ok === false) {
      trialTone = "refused";
      trialLine = trialRun.text;
    } else {
      trialTone = "ok";
      trialLine = trialRun.text;
    }
  }

  // 6. 拒办时禁用确认/批准
  const canApprove = trialTone !== "refused";

  // 7. undoBlocked
  const undoBlocked = Boolean(preview.undoBlocked || trialRun?.undoBlocked);

  // 8. 提示列表
  const notes: string[] = ["预检仅供参考，执行时以当时的总会账为准"];
  if (undoBlocked) {
    notes.push("批准后此项不可收回");
  }
  if (trialTone === "unverified") {
    notes.push("未经引擎核对");
  }
  if (Array.isArray(preview.notes)) {
    for (const n of preview.notes) {
      if (
        !n ||
        n.includes("仅供参考，执行时以当时的总会账为准") ||
        (undoBlocked && n === "批准后此项不可收回") ||
        (trialTone === "unverified" && n === "未经引擎核对")
      ) {
        continue;
      }
      notes.push(n);
    }
  }

  return {
    title,
    lines,
    hostLine,
    cosignLine,
    trialLine,
    trialTone,
    notes,
    undoBlocked,
    canApprove,
  };
}

/**
 * 草稿列表里的组织短标题（SPEC §4.14 契约）。
 * 优先级：
 * 1. 取自 proposal.org 与 proposal.op，匹配登记表得到诸如“总会·竞拍置产”；
 * 2. actionPayload.summary（若有）；
 * 3. 拿不到时兜底显示“组织经营”；
 * 4. 非 edict_org 草稿返回 null。
 */
export function formatOrgDraftBadge(draft: {
  proposalKind?: string | null;
  proposal?: { org?: string; op?: string; [key: string]: unknown } | null;
  actionPayload?: {
    proposal?: { org?: string; op?: string; [key: string]: unknown } | null;
    summary?: string | null;
    [key: string]: unknown;
  } | null;
  summary?: string | null;
}): string | null {
  if (draft.proposalKind !== "edict_org") return null;
  const proposal = draft.proposal ?? draft.actionPayload?.proposal;
  const orgKey = proposal?.org;
  const opKey = proposal?.op;
  if (orgKey) {
    const mod = getOrgModule(orgKey);
    const orgName = mod?.name ?? orgKey;
    const opDef = opKey ? mod?.ops.find((o) => o.key === opKey) : undefined;
    const opLabel = opDef?.label ?? opKey ?? "";
    return opLabel ? `${orgName}·${opLabel}` : orgName;
  }
  const summary = draft.summary ?? draft.actionPayload?.summary;
  if (summary && typeof summary === "string" && summary.trim()) {
    return summary.trim();
  }
  return "组织经营";
}


