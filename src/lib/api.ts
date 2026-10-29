import { getCurrentUser, type CurrentUser } from "@/auth/current-user";
import { createHash } from "node:crypto";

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

export function fail<T = unknown>(code: number, error: string, status = 200, data?: T): Response {
  // 失败也允许带 data：聊天降级要把「已保存的玩家消息/可重试的回复」交回界面，
  // 不能因为没配模型就只回一句错误、把已经落库的草稿丢掉。
  const body: Envelope<T> = { ok: false, code, error, ...(data === undefined ? {} : { data }) };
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

/**
 * 载荷指纹（P1b-2 工单 §8「同一键改载荷拒绝」）。
 *
 * 只对**会决定结果的那几个字段**取指纹，不把整份 body 拼进去：
 * - 方案（`ops`）与版本（`expectedSaveVersion`/`expectedOrgRevision`）；
 * - 主办与种子（判定要用）。
 *
 * 刻意**不含**客户端的其他杂物（比如 UI 带来的 `note`、时间戳）——
 * 那些变了不该算「换了方案」，否则重试会莫名其妙被拒。
 */
export function payloadFingerprint(parts: unknown): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}
