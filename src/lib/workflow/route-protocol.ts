/**
 * T07-P2 legacy 入口协议/route 判别（#92 §2.3；纯函数，无 draft 依赖）。
 */

export type WorkflowRouteClass = "legacy" | "p2_drafter" | "p2_fast" | "unknown";

export const ROUTE_PROTOCOL_ERROR = {
  P2_ROUTE_REQUIRES_P2_ENTRY: "P2_ROUTE_REQUIRES_P2_ENTRY",
  ROUTE_PROTOCOL_UNKNOWN: "ROUTE_PROTOCOL_UNKNOWN",
  P2_DRAFTER_NOT_EXECUTABLE: "P2_DRAFTER_NOT_EXECUTABLE",
  AWAITING_SEAL_NOT_EXECUTABLE: "AWAITING_SEAL_NOT_EXECUTABLE",
} as const;

export type RouteProtocolErrorCode =
  (typeof ROUTE_PROTOCOL_ERROR)[keyof typeof ROUTE_PROTOCOL_ERROR];

export type WorkflowRouteRow = {
  protocolVersion: number;
  routeMode: string | null;
};

export type WorkflowRouteStatusRow = WorkflowRouteRow & {
  status: string;
};

/** 与服务端门禁一致的只读分类（DTO 须与此函数结果一致）。 */
export function classifyWorkflowRoute(row: WorkflowRouteRow): WorkflowRouteClass {
  const pv = row.protocolVersion;
  const rm = row.routeMode;

  if (pv === 1 && (rm === null || rm === undefined)) {
    return "legacy";
  }
  if (pv === 2 && rm === "drafter") {
    return "p2_drafter";
  }
  if (pv === 2 && rm === "fast") {
    return "p2_fast";
  }
  return "unknown";
}

export function routeClassificationDto(row: WorkflowRouteRow): {
  protocolVersion: number;
  routeMode: string | null;
  routeClass: WorkflowRouteClass;
} {
  return {
    protocolVersion: row.protocolVersion,
    routeMode: row.routeMode ?? null,
    routeClass: classifyWorkflowRoute(row),
  };
}

/**
 * 只读聚合审计建议字段（生产分布评估用）：
 * protocol_version, route_mode, status, revision, revision_no,
 * source_root_id, source_type, source_mode, intent_type,
 * approved_payload_fp IS NOT NULL, executed_version IS NOT NULL,
 * created_at, updated_at
 */
