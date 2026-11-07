import { executeCronTick } from "@/lib/cron/tick";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET /api/cron/tick
 *
 * 定时自动推进接口（T05 切片二）。
 * 校验 CRON_SECRET Bearer 鉴权，支持可选 ?slot= 参数。
 * 遍历所有开启 auto_on 且未归档的存档，以各自的 save.user_id 执行 dispatchInSave。
 * 控制单批最多 30 档、并发 3、剩余时间预算 < 15s 时优雅截断。
 */
export async function GET(request: Request): Promise<Response> {
  return executeCronTick(request);
}
