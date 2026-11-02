/**
 * T07-P2 fast 资格（方案 §5A）。
 */

import { payloadFingerprint } from "@/lib/api";

export type FastEligibilityContext = {
  sourceKind: "single_message" | "summon" | "meeting_resolution" | string;
  sourceText: string;
  oracleText: string;
  actionPayload: Record<string, unknown>;
  /** 召见：消息链是否完整、轮次是否已终结 */
  summonTrust?: {
    roundClosed: boolean;
    messageIdsComplete: boolean;
  };
};

export type FastEligibilityResult = {
  eligible: boolean;
  reasons: string[];
};

/** 窄语法：匹配 simple_grant 口谕并返回是否覆盖全文（除空白标点）。 */
export function matchFullSourceSimpleGrant(sourceText: string): {
  ok: boolean;
  composite: boolean;
  remainder: string;
} {
  const normalized = sourceText.replace(/\s+/g, "").trim();
  if (!normalized) return { ok: false, composite: false, remainder: normalized };

  if (/并|；|，(?=.*[\u4e00-\u9fff].*查|办|除)/u.test(normalized)) {
    return { ok: false, composite: true, remainder: normalized };
  }

  const grantOnly =
    /^拨银(?:[\d百千万]+|一百|五十)(?:两|万两)?$/u.test(normalized) ||
    /^拨(?:给)?[\d百千万]+两$/u.test(normalized);
  if (grantOnly) return { ok: true, composite: false, remainder: "" };

  const partial = normalized.match(/^拨银[\d百千万两]+/u);
  if (partial && partial[0]!.length < normalized.length) {
    return { ok: false, composite: true, remainder: normalized.slice(partial[0]!.length) };
  }

  return { ok: false, composite: false, remainder: normalized };
}

function parseGrantAmountFromText(sourceText: string): string | null {
  const t = sourceText.replace(/\s+/g, "");
  if (/一百两/.test(t)) return "100两";
  const m = t.match(/(\d+(?:\.\d+)?)(万两|两)/u);
  return m ? `${m[1]}${m[2]}` : null;
}

/** 载荷与来源解析一致（首期：拨款数额）。 */
export function assertGrantPayloadMatchesSource(
  sourceText: string,
  actionPayload: Record<string, unknown>,
): boolean {
  const fromText = parseGrantAmountFromText(sourceText);
  if (!fromText) return false;
  const proposal = actionPayload.proposal;
  if (!proposal || typeof proposal !== "object") return false;
  const p = proposal as Record<string, unknown>;
  const amount = p.amount;
  const unit = p.amount_unit;
  if (typeof amount !== "string" || (unit !== "两" && unit !== "万两")) return false;
  const payloadKey = `${amount}${unit}`;
  return payloadKey === fromText || payloadKey.replace(/^0+/, "") === fromText.replace(/^0+/, "");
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
    const trust = ctx.summonTrust;
    if (!trust?.roundClosed || !trust?.messageIdsComplete) {
      reasons.push("SUMMON_INCOMPLETE_O2");
    }
  }

  const actType = (ctx.actionPayload.actType ?? ctx.actionPayload.type) as string | undefined;
  if (actType !== "拨款") {
    reasons.push("NOT_SIMPLE_GRANT");
  }

  const match = matchFullSourceSimpleGrant(ctx.sourceText);
  if (match.composite) reasons.push("COMPOSITE_SOURCE");
  if (!match.ok) reasons.push("SOURCE_NOT_FULL_GRANT");

  if (!assertGrantPayloadMatchesSource(ctx.sourceText, ctx.actionPayload)) {
    reasons.push("GRANT_PAYLOAD_SOURCE_MISMATCH");
  }

  return { eligible: reasons.length === 0, reasons };
}

export function singleActionAckFingerprint(parts: {
  phrase: string;
  contentRevision: number;
  actionPayloadFp: string;
  oracleTextFp: string;
  sourceRootId: string;
  sourceVersion: number;
  sourceFingerprint: string;
}): string {
  return payloadFingerprint({ ...parts, routeMode: "fast" });
}
