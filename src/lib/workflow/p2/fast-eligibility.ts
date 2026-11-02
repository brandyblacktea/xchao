/**
 * T07-P2 fast 资格（R19/R16）。
 */

import { parseSimpleGrantFullSource, sourceFullyParsed } from "@/lib/workflow/p2/simple-grant-parser";

export type SummonTrustEvidence = {
  /** 服务端读器输出，非客户端 bool  alone */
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

function proposalOf(payload: Record<string, unknown>): Record<string, unknown> | null {
  const p = payload.proposal;
  return p && typeof p === "object" ? (p as Record<string, unknown>) : null;
}

/** 按执行 schema 校验 payload 字段均能在来源中证明（首期拨款）。 */
export function assertGrantPayloadMatchesParsed(
  parsed: { amount: string; amountUnit: "两" | "万两" },
  actionPayload: Record<string, unknown>,
  sourceText: string,
): boolean {
  const proposal = proposalOf(actionPayload);
  if (!proposal) return false;
  if ((actionPayload.actType ?? actionPayload.type) !== "拨款") return false;

  const amount = proposal.amount;
  const unit = proposal.amount_unit;
  if (typeof amount !== "string" || (unit !== "两" && unit !== "万两")) return false;
  if (amount !== parsed.amount || unit !== parsed.amountUnit) return false;

  const extraKeys = ["target", "ledger", "actor", "details", "summary"] as const;
  for (const key of extraKeys) {
    if (proposal[key] != null && proposal[key] !== "") {
      const raw = sourceText.replace(/\s+/g, "");
      const val = String(proposal[key]);
      if (!raw.includes(val.replace(/\s+/g, ""))) return false;
    }
  }

  if (Array.isArray(actionPayload.argv) && actionPayload.argv.length > 0) return false;
  if (actionPayload.ops != null) return false;

  return true;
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
  const a = [...evidence.messageIds].sort().join(",");
  const b = [...evidence.expectedMessageIds].sort().join(",");
  if (a !== b) reasons.push("SUMMON_MESSAGE_CHAIN_INCOMPLETE");
  if (evidence.readerVersion < 1) reasons.push("SUMMON_READER_STALE");
  if (evidence.sourceVersion !== evidence.expectedSourceVersion) reasons.push("SOURCE_VERSION_MISMATCH");
  return reasons;
}

export function evaluateFastEligibility(ctx: FastEligibilityContext): FastEligibilityResult {
  const reasons: string[] = [];

  if (ctx.sourceKind === "meeting_resolution") {
    return { eligible: false, reasons: ["MEETING_DRAFTER_ONLY"] };
  }

  if (ctx.sourceKind !== "single_message" && ctx.sourceKind !== "summon") {
    return { eligible: false, reasons: ["UNSUPPORTED_SOURCE_KIND"] };
  }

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

  const parsed = parseSimpleGrantFullSource(ctx.sourceText);
  if (!parsed || !sourceFullyParsed(ctx.sourceText, parsed)) {
    reasons.push("SOURCE_NOT_FULL_GRANT");
  } else if (!assertGrantPayloadMatchesParsed(parsed, ctx.actionPayload, ctx.sourceText)) {
    reasons.push("GRANT_PAYLOAD_SOURCE_MISMATCH");
  }

  return { eligible: reasons.length === 0, reasons };
}

export { parseSimpleGrantFullSource, sourceFullyParsed };
