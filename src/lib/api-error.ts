import { randomBytes } from "node:crypto";

import { ambientSecrets, redactLog } from "@/lib/redact";

function fail(code: number, error: string, status = 200): Response {
  return Response.json(
    { ok: false, code, error },
    { status, headers: { "cache-control": "no-store" } },
  );
}

/**
 * 统一的「异常 → 失败信封」出口（SPEC §5.12 / §5.5）。
 *
 * 为什么不能直接把 `err.message` 回给浏览器：数据库驱动的报错会把**整条 SQL 与参数**
 * 放进 message（`Failed query: insert into "provider" … params: <密文>`），
 * 玩家 API key 的密文、连接串口令、内部表结构都可能因此漏到前端。§5.12 要求
 * 「玩家 API key 永不回传浏览器」，所以只有**明确给玩家看的错误**才允许原文透出。
 *
 * 两类原文透出：
 * 1. `PlayerFacingError`：接口层显式标记的校验错误（如参数不合法）；
 * 2. 各模块已有的业务错误类型：它们本来就用中文对玩家/界面说话，名字集中在
 *    `SAFE_ERROR_NAMES`（这些类都按仓库约定设置了稳定的 `name`）。
 *
 * 其余一律回固定文案 + 随机短编号；原始错误经 `redactLog` 脱敏后带同一编号写
 * `console.error`。浏览器拿不到编号之外的任何异常内容，排查靠服务端日志对编号。
 */

/** 接口层显式标记的「可以给玩家看」的校验错误。 */
export class PlayerFacingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlayerFacingError";
  }
}

/**
 * 允许原文透出的业务错误名白名单。
 *
 * 只放仓库自己的错误类型（`src/**` 里 `extends Error` 并设置了 `name` 的类），
 * 不放驱动/运行时错误（`Error`、`PostgresError` 等），避免把内部报错重新放出去。
 */
export const SAFE_ERROR_NAMES: ReadonlySet<string> = new Set([
  // 接口层校验
  "PlayerFacingError",
  // 执行/幂等（engine-client）
  "IdempotencyPending",
  "IdempotencyConflict",
  "LegacyUndoKeyConflict",
  "VersionConflict",
  // AI
  "ModelUnavailableError",
  "OpenError",
  "KeyDecryptError",
  "KeyConfigError",
  // 文本层
  "PlayError",
  // 聊天
  "ChatError",
  "ChatNotFoundError",
  "ChatIdempotencyConflict",
  "ChatPendingError",
  "ChatVersionConflict",
  // 会议
  "MeetingError",
  "MeetingNotFoundError",
  "MeetingConflictError",
  "MeetingBusyError",
  "MeetingSummaryFormatError",
  // 组织/职权变更
  "ChangeError",
  "ChangeValidationError",
  "ChangeRejected",
  "UnknownOpError",
  "OrderVersionConflict",
  "OrgDataError",
  "UndoSourceUnknown",
  // 立绘/归档
  "PortraitError",
  "ChunkError",
  "ExportSessionError",
]);

export interface ApiErrorContext {
  /** 失败信封里的 `code`（保持各路由原来的值，如 1/2/409）。 */
  code: number;
  /** HTTP 状态码；不传则与 `fail()` 一样是 200。 */
  status?: number;
  /** 日志里的出错位置，如 `POST /api/llm`。 */
  area: string;
}

/** 该异常是否允许把原文回给浏览器。 */
export function isExposableError(err: unknown): boolean {
  if (err instanceof PlayerFacingError) return true;
  if (!(err instanceof Error)) return false;
  return SAFE_ERROR_NAMES.has(err.name);
}

/**
 * 随机短编号：8 位十六进制，够区分一次请求、又不带任何内部信息。
 *
 * 导出给探针类接口（如 /api/health 的库/引擎探针）复用：同一个编号要同时出现在
 * 对外的粗分类 reason 与服务端脱敏日志里，排查时靠它对上号。
 */
export function newInternalErrorId(): string {
  return randomBytes(4).toString("hex");
}

/**
 * 内部错误落日志的唯一写法：`[api-error][area][编号] 脱敏后的 name/message`。
 *
 * 不写原始堆栈（可能夹带请求体片段）；日志里只有编号能把浏览器侧看到的编号
 * 对应回一次具体的服务端错误。
 */
export function logInternalError(err: unknown, area: string, id: string): void {
  console.error(`[api-error][${area}][${id}] ${redactLog(err, ambientSecrets())}`);
}

/** 内部错误的固定文案；编号是给用户报障、给日志检索的唯一线索。 */
export function internalErrorMessage(id: string): string {
  return `服务器内部错误（编号 ${id}）`;
}

/**
 * 把 catch 到的异常转成失败响应。
 *
 * - 已知业务错误 / `PlayerFacingError` → `fail(code, 原文, status)`；
 * - 其他 → 固定文案（不同编号）+ 服务端日志（脱敏、带同一编号）。
 */
export function failFromError(err: unknown, context: ApiErrorContext): Response {
  const status = context.status ?? 200;

  if (isExposableError(err)) {
    return fail(context.code, err instanceof Error ? err.message : String(err), status);
  }

  const id = newInternalErrorId();
  logInternalError(err, context.area, id);
  return fail(context.code, internalErrorMessage(id), status);
}
