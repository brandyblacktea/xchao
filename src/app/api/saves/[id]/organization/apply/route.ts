import { apiUser } from "@/lib/api";
import { applyOrganizationRequest } from "@/lib/org/changes/apply-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/saves/:id/organization/apply —— 正式应用方案（P1b-2 工单 §4、§5、§8）。
 *
 * 业务实现在 `@/lib/org/changes/apply-service`；路由只做鉴权并把请求转过去。
 * 路由文件不许导出 HTTP 方法以外的运行时符号（Next 的类型守卫会拦），
 * 所以服务函数与它的输入类型都留在 lib 里。
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;
  return applyOrganizationRequest(request, params, auth);
}
