/**
 * T07-P2 fast 资格（R19–R27）。
 */

import {
  FAST_PATH_DISABLED_REASON,
  T07_P2_FAST_PATH_ENABLED,
} from "@/lib/workflow/p2/fast-path-policy";
import { parseSimpleGrantFullSource, sourceFullyParsed } from "@/lib/workflow/p2/simple-grant-parser";

export type SummonTrustEvidence = {
  readerVersion: number;
  roundClosed: boolean;
  messageIds: string[];
  expectedMessageIds: string[];
  aggregateText: string;
  sourceVersion: number;
  expectedSourceVersion: number;
};

export type FastEligibilityContext = {
  sourceKind: "single_message" | "summon" | "meeting_resolution" | string;
  sourceText: string;
  oracleText: string;
  actionPayload: Record<string, unknown>;
  summonTrust?: SummonTrustEvidence;
};

export type FastEligibilityResult = {
  eligible: boolean;
  reasons: string[];
};

const GRANT_PAYLOAD_TOP_KEYS = new Set(["actType", "proposal"]);
const GRANT_PROPOSAL_KEYS = new Set(["amount", "amount_unit"]);

/** 服务端消息 ID 语法（锁内读器输出；禁止嵌入分隔符碰撞）。 */
export function isValidServerMessageId(id: string): boolean {
  const s = id.trim();
  if (s.length < 8 || s.length > 128) return false;
  if (s.includes("\0")) return false;
  return /^[a-zA-Z0-9_-]+$/.test(s);
}

export function messageIdChainsStrictEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function proposalOf(payload: Record<string, unknown>): Record<string, unknown> | null {
  const p = payload.proposal;
  return p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : null;
}

/** 来源/载荷预检（fast 关闭时仍用于单测与后续 builder 回归）。 */
export function evaluateFastSourceAndPayloadChecks(ctx: FastEligibilityContext): string[] {
  const reasons: string[] = [];

  if (ctx.oracleText.replace(/\s+/g, "") !== ctx.sourceText.replace(/\s+/g, "")) {
    reasons.push("ORACLE_SOURCE_MISMATCH");
  }

  if (ctx.sourceKind === "summon") {
    reasons.push(...evaluateSummonTrust(ctx.summonTrust));
    if (
      ctx.summonTrust &&
      typeof ctx.summonTrust.aggregateText === "string" &&
      ctx.summonTrust.aggregateText.replace(/\s+/g, "") !== ctx.sourceText.replace(/\s+/g, "")
    ) {
      reasons.push("SUMMON_AGGREGATE_MISMATCH");
    }
  }

  reasons.push(...assertGrantPayloadStrictSchema(ctx.actionPayload));

  const parsed = parseSimpleGrantFullSource(ctx.sourceText);
  if (!parsed || !sourceFullyParsed(ctx.sourceText, parsed)) {
    reasons.push("SOURCE_NOT_FULL_GRANT");
  } else if (!assertGrantPayloadMatchesParsed(parsed, ctx.actionPayload)) {
    reasons.push("GRANT_AMOUNT_MISMATCH");
  }

  return reasons;
}

export function assertGrantPayloadStrictSchema(actionPayload: Record<string, unknown>): string[] {
  const reasons: string[] = [];
  for (const key of Object.keys(actionPayload)) {
    if (!GRANT_PAYLOAD_TOP_KEYS.has(key)) reasons.push("GRANT_PAYLOAD_UNKNOWN_FIELD");
  }
  if (actionPayload.actType !== "拨款") reasons.push("GRANT_ACT_TYPE_INVALID");
  if (actionPayload.type != null && actionPayload.type !== actionPayload.actType) {
    reasons.push("GRANT_TYPE_CONFLICT");
  }
  const proposal = proposalOf(actionPayload);
  if (!proposal) {
    reasons.push("GRANT_PROPOSAL_MISSING");
    return reasons;
  }
  for (const key of Object.keys(proposal)) {
    if (!GRANT_PROPOSAL_KEYS.has(key)) reasons.push("GRANT_PROPOSAL_UNKNOWN_FIELD");
  }
  if (Array.isArray(actionPayload.argv) && actionPayload.argv.length > 0) {
    reasons.push("GRANT_ARGV_NOT_ALLOWED");
  }
  if (actionPayload.ops != null) reasons.push("GRANT_OPS_NOT_ALLOWED");
  return reasons;
}

export function assertGrantPayloadMatchesParsed(
  parsed: { amount: string; amountUnit: "两" | "万两" },
  actionPayload: Record<string, unknown>,
): boolean {
  const proposal = proposalOf(actionPayload);
  if (!proposal) return false;
  const amount = proposal.amount;
  const unit = proposal.amount_unit;
  if (typeof amount !== "string" || (unit !== "两" && unit !== "万两")) return false;
  return amount === parsed.amount && unit === parsed.amountUnit;
}

export function evaluateSummonTrust(evidence: SummonTrustEvidence | undefined): string[] {
  if (!evidence) return ["SUMMON_TRUST_MISSING"];
  const reasons: string[] = [];
  if (!evidence.roundClosed) reasons.push("SUMMON_ROUND_OPEN");
  if (
    !Array.isArray(evidence.messageIds) ||
    !Array.isArray(evidence.expectedMessageIds) ||
    typeof evidence.aggregateText !== "string" ||
    typeof evidence.readerVersion !== "number" ||
    typeof evidence.sourceVersion !== "number" ||
    typeof evidence.expectedSourceVersion !== "number"
  ) {
    reasons.push("SUMMON_TRUST_INCOMPLETE");
    return reasons;
  }
  if (evidence.messageIds.length === 0 || evidence.expectedMessageIds.length === 0) {
    reasons.push("SUMMON_MESSAGE_IDS_EMPTY");
    return reasons;
  }
  if (
    !messageIdChainsStrictEqual(evidence.messageIds, evidence.expectedMessageIds)
  ) {
    reasons.push("SUMMON_MESSAGE_CHAIN_ORDER_MISMATCH");
  }
  for (const id of evidence.messageIds) {
    if (!isValidServerMessageId(String(id))) {
      reasons.push("SUMMON_MESSAGE_ID_SYNTAX");
      break;
    }
  }
  const uniq = (ids: string[]) => new Set(ids).size === ids.length;
  if (!uniq(evidence.messageIds) || !uniq(evidence.expectedMessageIds)) {
    reasons.push("SUMMON_MESSAGE_IDS_DUPLICATE");
  }
  if (evidence.readerVersion < 1) reasons.push("SUMMON_READER_STALE");
  if (evidence.sourceVersion !== evidence.expectedSourceVersion) reasons.push("SOURCE_VERSION_MISMATCH");
  return reasons;
}

export function evaluateFastEligibility(ctx: FastEligibilityContext): FastEligibilityResult {
  if (ctx.sourceKind === "meeting_resolution") {
    return { eligible: false, reasons: ["MEETING_DRAFTER_ONLY"] };
  }

  if (ctx.sourceKind !== "single_message" && ctx.sourceKind !== "summon") {
    return { eligible: false, reasons: ["UNSUPPORTED_SOURCE_KIND"] };
  }

  const reasons: string[] = [];
  if (!T07_P2_FAST_PATH_ENABLED) {
    reasons.push(FAST_PATH_DISABLED_REASON);
  }

  reasons.push(...evaluateFastSourceAndPayloadChecks(ctx));

  if (!T07_P2_FAST_PATH_ENABLED) {
    return { eligible: false, reasons };
  }

  return { eligible: reasons.length === 0, reasons };
}

export { parseSimpleGrantFullSource, sourceFullyParsed };
