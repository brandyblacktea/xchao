import { getCurrentUser, type CurrentUser } from "@/auth/current-user";

/**
 * 统一信封（SPEC §5.5）：`{ ok, code, data, error }`，`code` 沿用引擎退出码。
 *
 * 引擎的真实退出码：0 成功／2 类型不支持／3 拒办／4 模型不可用／5 世外待票拟，
 * 另有 1（引擎一般错误）与 124（函数超时）。SPEC 的信封枚举只列了 0/2/3/4/5，
 * 这里不吞掉 1 与 124——把真实退出码改成枚举里的值，排查时就没法定位了。
 */

export type Envelope<T = unknown> = {
  ok: boolean;
  code: number;
  data?: T;
  error?: string;
};

export function ok<T>(data: T, code = 0): Response {
  const body: Envelope<T> = { ok: true, code, data };
  return Response.json(body, { headers: { "cache-control": "no-store" } });
}

export function fail(code: number, error: string, status = 200): Response {
  const body: Envelope = { ok: false, code, error };
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

/** 接口鉴权：未登录 401，其余返回用户。 */
export async function apiUser(): Promise<{ user: CurrentUser } | { response: Response }> {
  const user = await getCurrentUser();
  if (!user) return { response: fail(401, "未登录", 401) };
  return { user };
}

/** 写接口必须带 `Idempotency-Key`（SPEC §5.5）；缺了就拒，别让客户端养成不带习惯。 */
export function idempotencyKey(request: Request): string | null {
  const raw = request.headers.get("idempotency-key");
  if (!raw) return null;
  const key = raw.trim();
  if (key.length === 0 || key.length > 64) return null;
  return key;
}
