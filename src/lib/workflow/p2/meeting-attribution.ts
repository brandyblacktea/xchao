/**
 * T07-P2 会议事项线归属（R17：无客户端 bool 开线）。
 */

export type ExistingResolution = {
  resolutionId: string;
  matterLineId: string;
  sourceMessageIds: readonly string[];
};

export type MatterLineAnchor = {
  matterLineId: string;
  anchorMessageIds: readonly string[];
};

function normalizeIds(ids: readonly string[]): string {
  return [...ids].sort().join(",");
}

export type MatterAttributionInput = {
  existingResolutions: ExistingResolution[];
  matterLines: MatterLineAnchor[];
  sourceMessageIds: string[];
  inheritMatterLineFromResolutionId?: string;
  /** 仅当 lock 内 matter-lines/open 已分配且锚点匹配 */
  serverMatterLineId?: string;
  /** 幂等：同 meeting+candidate 已有 resolution */
  idempotentResolution?: ExistingResolution | null;
};

export type MatterAttributionResult =
  | { ok: true; action: "inherit"; matterLineId: string }
  | { ok: true; action: "open_first_line" }
  | { ok: true; action: "bind_server_line"; matterLineId: string }
  | { ok: false; errorCode: "MATTER_LINE_REQUIRES_INHERIT" | "MATTER_ATTRIBUTION_UNKNOWN" | "MATTER_LINE_ANCHOR_MISMATCH" };

export function resolveMatterLineAttribution(input: MatterAttributionInput): MatterAttributionResult {
  if (input.idempotentResolution) {
    return { ok: true, action: "inherit", matterLineId: input.idempotentResolution.matterLineId };
  }

  if (input.inheritMatterLineFromResolutionId) {
    const src = input.existingResolutions.find(
      (e) => e.resolutionId === input.inheritMatterLineFromResolutionId,
    );
    if (!src) return { ok: false, errorCode: "MATTER_ATTRIBUTION_UNKNOWN" };
    return { ok: true, action: "inherit", matterLineId: src.matterLineId };
  }

  if (input.serverMatterLineId) {
    const line = input.matterLines.find((l) => l.matterLineId === input.serverMatterLineId);
    if (!line) return { ok: false, errorCode: "MATTER_ATTRIBUTION_UNKNOWN" };
    const incoming = normalizeIds(input.sourceMessageIds);
    const anchor = normalizeIds(line.anchorMessageIds);
    if (incoming !== anchor && !anchor.split(",").every((id) => incoming.includes(id))) {
      return { ok: false, errorCode: "MATTER_LINE_ANCHOR_MISMATCH" };
    }
    return { ok: true, action: "bind_server_line", matterLineId: line.matterLineId };
  }

  const incoming = normalizeIds(input.sourceMessageIds);
  if (input.matterLines.length === 0 && input.existingResolutions.length === 0) {
    if (incoming.length === 0) return { ok: false, errorCode: "MATTER_ATTRIBUTION_UNKNOWN" };
    return { ok: true, action: "open_first_line" };
  }

  if (incoming.length === 0) {
    return { ok: false, errorCode: "MATTER_ATTRIBUTION_UNKNOWN" };
  }

  for (const ex of input.existingResolutions) {
    const set = normalizeIds(ex.sourceMessageIds);
    if (set === incoming) {
      return { ok: false, errorCode: "MATTER_LINE_REQUIRES_INHERIT" };
    }
    const a = new Set(ex.sourceMessageIds);
    if (input.sourceMessageIds.some((id) => a.has(id))) {
      return { ok: false, errorCode: "MATTER_ATTRIBUTION_UNKNOWN" };
    }
  }

  for (const line of input.matterLines) {
    const anchor = new Set(line.anchorMessageIds);
    if (input.sourceMessageIds.some((id) => anchor.has(id))) {
      return { ok: false, errorCode: "MATTER_ATTRIBUTION_UNKNOWN" };
    }
  }

  return { ok: false, errorCode: "MATTER_ATTRIBUTION_UNKNOWN" };
}

/** @deprecated R17：客户端 bool 不再开线 */
export function resolveMatterLineAttributionLegacyExplicitNew(
  input: MatterAttributionInput & { explicitNewMatterLine?: boolean },
): MatterAttributionResult {
  if (input.explicitNewMatterLine) {
    return { ok: false, errorCode: "MATTER_ATTRIBUTION_UNKNOWN" };
  }
  return resolveMatterLineAttribution(input);
}
