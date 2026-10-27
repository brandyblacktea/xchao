/**
 * 鉴权相关的环境判定（只读环境变量，不含业务逻辑）。
 *
 * 规矩（SPEC §5.8）：
 * - 线上必须有 `APP_PASSWORD`，没有就整站拒绝服务——否则任何拿到 URL 的人都能用你的号。
 * - 本地开发留空即不拦截，省去每次起服务都要输口令。
 * - 签名密钥取 `APP_SECRET`；本地没设时用固定的开发密钥，线上没设则视为配置错误。
 */

/** 本地开发专用密钥，只在非线上环境生效。写死在代码里是安全的，因为它只用于本地。 */
export const DEV_SESSION_SECRET = "xchao-local-dev-only-secret";

export function isProduction(): boolean {
  // 审阅修正（2026-10-27）：原为 `NODE_ENV === "production" && VERCEL === "1"`。
  // 用 && 会在「非 Vercel 的生产部署」（自托管、Docker、别家 PaaS：NODE_ENV=production
  // 但没有 VERCEL）下取 false，于是未设 APP_PASSWORD 时 isAuthDisabled() 为 true，
  // **整站无口令放行**，getCurrentUser() 还会返回 admin 身份。实测确认过。
  // 鉴权必须 fail closed，所以改成 ||：两者任一成立即视为线上。
  //
  // 原注释担心「本地 next build 也是 production，会被口令拦住」——这一点不成立：
  // 构建期不走 proxy，而首页是 force-dynamic、不参与预渲染。本地若要跑
  // `npm start`（生产服务器），本就该设口令，这与 .env.example 的口径一致。
  return process.env.NODE_ENV === "production" || process.env.VERCEL === "1";
}

export function getAppPassword(): string {
  return process.env.APP_PASSWORD ?? "";
}

/** 口令是否处于「不拦截」状态（只有本地开发且没设口令时成立）。 */
export function isAuthDisabled(): boolean {
  return getAppPassword().length === 0 && !isProduction();
}

/** 解析会话密钥；返回 null 表示线上缺配置，调用方应按拒绝服务处理。 */
export function resolveSessionSecret(): string | null {
  const secret = process.env.APP_SECRET ?? "";
  if (secret.length > 0) return secret;
  if (isProduction()) return null;
  return DEV_SESSION_SECRET;
}
