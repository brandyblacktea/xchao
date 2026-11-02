/**
 * T07-P2 会议事项线归属（方案 §7.3；decree 启用前纯函数验收）。
 */

export type ExistingResolution = {
  resolutionId: string;
  matterLineId: string;
  sourceMessageIds: readonly string[];
};

function normalizeIds(ids: readonly string[]): string {
  return [...ids].sort().join(",");
}

export type MatterAttributionInput = {
  existing: ExistingResolution[];
  sourceMessageIds: string[];
  inheritMatterLineFromResolutionId?: string;
  explicitNewMatterLine?: boolean;
};

export type MatterAttributionResult =
  | { ok: true; action: "inherit"; matterLineId: string }
  | { ok: true; action: "new_line" }
  | { ok: false; errorCode: "MATTER_LINE_REQUIRES_INHERIT" | "MATTER_ATTRIBUTION_UNKNOWN" };

export function resolveMatterLineAttribution(input: MatterAttributionInput): MatterAttributionResult {
  if (input.inheritMatterLineFromResolutionId) {
    const src = input.existing.find((e) => e.resolutionId === input.inheritMatterLineFromResolutionId);
    if (!src) return { ok: false, errorCode: "MATTER_ATTRIBUTION_UNKNOWN" };
    return { ok: true, action: "inherit", matterLineId: src.matterLineId };
  }

  if (input.explicitNewMatterLine) {
    return { ok: true, action: "new_line" };
  }

  const incoming = normalizeIds(input.sourceMessageIds);
  if (incoming.length === 0) {
    return { ok: false, errorCode: "MATTER_ATTRIBUTION_UNKNOWN" };
  }

  for (const ex of input.existing) {
    const set = normalizeIds(ex.sourceMessageIds);
    if (set === incoming) {
      return { ok: false, errorCode: "MATTER_LINE_REQUIRES_INHERIT" };
    }
    const a = new Set(ex.sourceMessageIds);
    const overlap = input.sourceMessageIds.some((id) => a.has(id));
    if (overlap) {
      return { ok: false, errorCode: "MATTER_ATTRIBUTION_UNKNOWN" };
    }
  }

  return { ok: false, errorCode: "MATTER_ATTRIBUTION_UNKNOWN" };
}
