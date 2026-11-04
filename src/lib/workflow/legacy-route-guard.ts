import { and, eq } from "drizzle-orm";

import { governanceWorkflow } from "@/db/schema";
import type { Tx } from "@/engine-client/dir";
import { WorkflowError } from "@/lib/workflow/errors";
import {
  classifyWorkflowRoute,
  ROUTE_PROTOCOL_ERROR,
  type RouteProtocolErrorCode,
  type WorkflowRouteRow,
  type WorkflowRouteStatusRow,
} from "@/lib/workflow/route-protocol";

export class RouteProtocolError extends WorkflowError {
  constructor(message: string, public readonly routeErrorCode: RouteProtocolErrorCode) {
    super(message, 409, 409, { errorCode: routeErrorCode });
    this.name = "RouteProtocolError";
  }
}

export { ROUTE_PROTOCOL_ERROR, classifyWorkflowRoute, routeClassificationDto } from "@/lib/workflow/route-protocol";

/**
 * 旧 review/draft/payload/preview/confirm/withdraw 共享门禁：仅 LEGACY。
 */
export function assertLegacyWorkflowRoute(row: WorkflowRouteRow): void {
  const kind = classifyWorkflowRoute(row);
  if (kind === "legacy") {
    return;
  }
  if (kind === "p2_drafter" || kind === "p2_fast") {
    throw new RouteProtocolError(
      "该工作流须通过拟旨专用入口处理，旧入口不可操作",
      ROUTE_PROTOCOL_ERROR.P2_ROUTE_REQUIRES_P2_ENTRY,
    );
  }
  throw new RouteProtocolError(
    "工作流协议或路由无法识别，已拒绝操作",
    ROUTE_PROTOCOL_ERROR.ROUTE_PROTOCOL_UNKNOWN,
  );
}

/**
 * 旧 executor / execute 路由：仅放行 LEGACY；P2 drafter 即使 status=approved 也拒绝。
 */
export function assertLegacyExecutorRoute(row: WorkflowRouteStatusRow): void {
  if (row.status === "awaiting_seal") {
    throw new RouteProtocolError(
      "拟旨事项尚待用印，不可经旧执行入口办理",
      ROUTE_PROTOCOL_ERROR.AWAITING_SEAL_NOT_EXECUTABLE,
    );
  }

  const kind = classifyWorkflowRoute(row);
  if (kind === "legacy") {
    return;
  }
  if (kind === "p2_drafter") {
    throw new RouteProtocolError(
      "拟旨工作流不可经旧执行入口办理",
      ROUTE_PROTOCOL_ERROR.P2_DRAFTER_NOT_EXECUTABLE,
    );
  }
  if (kind === "p2_fast") {
    throw new RouteProtocolError(
      "该工作流须通过拟旨专用入口执行，旧执行入口不可办理",
      ROUTE_PROTOCOL_ERROR.P2_ROUTE_REQUIRES_P2_ENTRY,
    );
  }
  throw new RouteProtocolError(
    "工作流协议或路由无法识别，已拒绝执行",
    ROUTE_PROTOCOL_ERROR.ROUTE_PROTOCOL_UNKNOWN,
  );
}

export interface WorkflowRouteScope {
  saveId: string;
  userId: string;
  workflowId: string;
}

/**
 * 幂等回放路径：callback 未执行，必须在返回缓存响应前读取当前行并复核 LEGACY。
 */
export async function assertLegacyWorkflowRouteOnIdempotencyReplay(
  tx: Tx,
  scope: WorkflowRouteScope,
): Promise<void> {
  const [row] = await tx
    .select({
      protocolVersion: governanceWorkflow.protocolVersion,
      routeMode: governanceWorkflow.routeMode,
    })
    .from(governanceWorkflow)
    .where(
      and(
        eq(governanceWorkflow.id, scope.workflowId),
        eq(governanceWorkflow.saveId, scope.saveId),
        eq(governanceWorkflow.userId, scope.userId),
      ),
    )
    .limit(1);
  if (!row) {
    throw new WorkflowError("工作流不存在", 1, 404);
  }
  assertLegacyWorkflowRoute(row);
}
