/**
 * T07-P2 会议事项线归属（R17/R23：精确 ID 集合 + 跨线重叠）。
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

function parseIdSet(ids: readonly string[]): Set<string> | null {
  const out = new Set<string>();
  for (const raw of ids) {
    const id = raw?.trim();
    if (!id) return null;
    if (out.has(id)) return null;
    out.add(id);
  }
  if (out.size === 0) return null;
  return out;
}

function setsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

function setsOverlap(a: Set<string>, b: Set<string>): boolean {
  for (const v of a) if (b.has(v)) return true;
  return false;
}

function incomingOverlapsExisting(
  incoming: Set<string>,
  input: MatterAttributionInput,
  excludeMatterLineId?: string,
): boolean {
  for (const ex of input.existingResolutions) {
    const exSet = parseIdSet(ex.sourceMessageIds);
    if (!exSet) return true;
    if (setsEqual(exSet, incoming)) return true;
    if (setsOverlap(exSet, incoming)) return true;
  }
  for (const line of input.matterLines) {
    if (excludeMatterLineId && line.matterLineId === excludeMatterLineId) continue;
    const anchor = parseIdSet(line.anchorMessageIds);
    if (!anchor) continue;
    if (setsOverlap(anchor, incoming)) return true;
  }
  return false;
}

export type MatterAttributionInput = {
  existingResolutions: ExistingResolution[];
  matterLines: MatterLineAnchor[];
  sourceMessageIds: string[];
  inheritMatterLineFromResolutionId?: string;
  serverMatterLineId?: string;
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

  const incoming = parseIdSet(input.sourceMessageIds);
  if (!incoming) return { ok: false, errorCode: "MATTER_ATTRIBUTION_UNKNOWN" };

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
    const anchor = parseIdSet(line.anchorMessageIds);
    if (!anchor || !setsEqual(incoming, anchor)) {
      return { ok: false, errorCode: "MATTER_LINE_ANCHOR_MISMATCH" };
    }
    if (incomingOverlapsExisting(incoming, input, input.serverMatterLineId)) {
      return { ok: false, errorCode: "MATTER_ATTRIBUTION_UNKNOWN" };
    }
    return { ok: true, action: "bind_server_line", matterLineId: line.matterLineId };
  }

  if (input.matterLines.length === 0 && input.existingResolutions.length === 0) {
    return { ok: true, action: "open_first_line" };
  }

  for (const ex of input.existingResolutions) {
    const exSet = parseIdSet(ex.sourceMessageIds);
    if (!exSet) return { ok: false, errorCode: "MATTER_ATTRIBUTION_UNKNOWN" };
    if (setsEqual(exSet, incoming)) {
      return { ok: false, errorCode: "MATTER_LINE_REQUIRES_INHERIT" };
    }
  }

  if (incomingOverlapsExisting(incoming, input)) {
    return { ok: false, errorCode: "MATTER_ATTRIBUTION_UNKNOWN" };
  }

  return { ok: false, errorCode: "MATTER_ATTRIBUTION_UNKNOWN" };
}

export function resolveMatterLineAttributionLegacyExplicitNew(
  input: MatterAttributionInput & { explicitNewMatterLine?: boolean },
): MatterAttributionResult {
  if (input.explicitNewMatterLine) {
    return { ok: false, errorCode: "MATTER_ATTRIBUTION_UNKNOWN" };
  }
  return resolveMatterLineAttribution(input);
}
