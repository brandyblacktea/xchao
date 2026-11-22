import { NextResponse, type NextRequest } from "next/server";

import { getAppPassword, isAuthDisabled, isProduction, resolveSessionSecret } from "@/auth/env";
import { safeNextPath } from "@/auth/redirect";
import { SESSION_COOKIE, verifySession } from "@/auth/session";

/**
 * 站门口（Next 16 的 proxy，即原来的 middleware）。
 *
 * 只做四件事，业务判断一律留给页面/接口：
 * 1. 线上缺 `APP_PASSWORD` 或 `APP_SECRET` → 整站 503（SPEC §5.8 硬要求）。
 * 2. `/api/cron/tick` 在通过整站 503 守门后放行，交由路由层 `CRON_SECRET` Bearer 常量时间校验（Fail-Closed）。
 * 3. 没有有效会话 → 跳登录页，并把原地址放进 `?next=`（经白名单校验）。
 * 4. 其余放行。
 *
 * 注意：Proxy 默认跑 Node.js 运行时（Next 16），所以 `node:crypto` 可用。
 */

const PUBLIC_PATHS = ["/login"];

function isPublic(pathname: string): boolean {
  if (pathname === "/api/health") return true;
  return PUBLIC_PATHS.includes(pathname);
}

export async function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  // 健康检查要能回答「为什么不可用」，所以放在拒绝服务之前；仅精确放行 /api/health，
  // 且 ?db=1 / ?engine=1 真实探活在路由内按登录态或运维 Bearer 令牌二次鉴权（SPEC §5.8）。
  if (pathname === "/api/health") return NextResponse.next();

  if (isProduction() && (getAppPassword().length === 0 || resolveSessionSecret() === null)) {
    return new NextResponse(
      "站点未配置访问口令（APP_PASSWORD / APP_SECRET），已拒绝服务。请站主在部署环境变量中补齐后重新部署。",
      {
        status: 503,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      },
    );
  }

  // 本地开发且未设口令：不拦截
  if (isAuthDisabled()) return NextResponse.next();

  if (isPublic(pathname)) return NextResponse.next();

  // Cron 定时推进接口自带 CRON_SECRET Bearer 常量时间鉴权（Fail-Closed，见 src/lib/cron/tick.ts）。
  // 必须放在生产环境 503 守门之后：缺失 APP_PASSWORD / APP_SECRET 时整站（含 Cron）仍须 503 拒绝服务；
  // 放在 Cookie 会话校验之前：外部定时调度器不带浏览器 Cookie，否则会被 307 重定向到 /login。
  if (pathname === "/api/cron/tick") return NextResponse.next();

  const secret = resolveSessionSecret();
  const token = request.cookies.get(SESSION_COOKIE)?.value;
  const session = secret ? verifySession(token, secret, Date.now()) : null;
  if (session) return NextResponse.next();

  const url = request.nextUrl.clone();
  url.pathname = "/login";
  url.search = "";
  const next = safeNextPath(pathname + search, "/");
  if (next !== "/") url.searchParams.set("next", next);
  return NextResponse.redirect(url);
}

export const config = {
  // 静态资源与图片优化不经过门口，否则 CSS/JS 会被口令拦住
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
