/**
 * 可执行载荷确认令牌（T07 第二切片 R10 · 修订契约 §4）。
 *
 * 场景：界面预览「拟执行内容」→ 玩家显式点「确认」→ 服务端签发短期确认令牌
 * → 批准（review approve）时必须携带该令牌。没有有效令牌一律 fail closed，
 * 服务端**不会**自行构建后直接批准。
 *
 * 设计要点：
 * 1. **无状态**：不新增数据库迁移、不落库；确认是 30 分钟有效的签名，
 *    批准快照里的 `approved_payload_fp` 已经绑定确认后的载荷内容。
 * 2. **绑定**：令牌绑定 `userId / saveId / workflowId / revision / oracleText / actionPayload`
 *    的指纹；改原文、改提案、改载荷或 revision+1 都会让旧令牌失效。
 * 3. **防伪造**：`base64url(JSON{v,u,s,w,r,pfp,iat})` + `base64url(HMAC-SHA256(body, secret))`；
 *    密钥复用会话密钥（`resolveSessionSecret()`），线上缺密钥 fail closed。
 * 4. **验签**用 `timingSafeEqual`，过期单独返回 `CONFIRMATION_EXPIRED`，其余不合法
 *    （签名/结构/claim 不符）统一返回 `CONFIRMATION_INVALID`。
 */

import { createHmac, timingSafeEqual } from "node:crypto";

import { resolveSessionSecret } from "@/auth/env";
import { payloadFingerprint } from "@/lib/api";

/** 确认令牌有效期：30 分钟。 */
export const PAYLOAD_CONFIRMATION_TTL_MS = 30 * 60 * 1000;

/**
 * 确认令牌长度上限（接口层先挡，避免拿超长串做无谓解析）。
 *
 * 令牌必须携带契约 §4.1 规定的全部 claim（三个 36 字符 UUID + 指纹 + 时间戳），
 * base64url 后正文约 260 字符、加 43 字符签名约 305~315 字符；因此上限取 512。
 * （任务卡曾写 256，物理上放不下契约要求的 claim。）
 */
export const PAYLOAD_CONFIRMATION_TOKEN_MAX_LENGTH = 512;

/** 令牌载荷版本号。 */
export const PAYLOAD_CONFIRMATION_VERSION = 1;

/** 确认令牌绑定的声明（claim）。 */
export interface PayloadConfirmationClaim {
  userId: string;
  saveId: string;
  workflowId: string;
  revision: number;
  oracleText: string;
  /** 确认后的可执行载荷（构建器输出，不一定是库里的原样载荷）。 */
  actionPayload: unknown;
}

export type PayloadConfirmationErrorCode =
  | "CONFIRMATION_REQUIRED"
  | "CONFIRMATION_INVALID"
  | "CONFIRMATION_EXPIRED";

/** 确认令牌校验失败（路由层映射为 400 + errorCode）。 */
export class PayloadConfirmationError extends Error {
  constructor(
    public readonly errorCode: PayloadConfirmationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PayloadConfirmationError";
  }
}

/** 确认令牌载荷结构（签发时写入、验签后读出）。 */
interface ConfirmationTokenPayload {
  v: number;
  u: string;
  s: string;
  w: string;
  r: number;
  pfp: string;
  iat: number;
}

function toBase64Url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function sign(bodyPart: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(bodyPart).digest();
}

function requireSecret(): string {
  const secret = resolveSessionSecret();
  if (!secret) {
    // 线上缺 APP_SECRET 时绝不签发/认可确认令牌（fail closed）。
    throw new PayloadConfirmationError(
      "CONFIRMATION_INVALID",
      "确认签名密钥未配置，暂时无法确认拟执行内容，请联系站主检查服务端配置。",
    );
  }
  return secret;
}

/**
 * 确认指纹：预览接口返回、确认/批准时重算比对的统一算法。
 *
 * 与 `previewPayloadFp` 同源：`payloadFingerprint({saveId, workflowId, revision, oracleText, actionPayload})`。
 * 载荷先经构建器重建，因此「预览时的载荷」与「确认/批准时的载荷」只要内容一致，指纹就一致。
 */
export function payloadConfirmationFingerprint(claim: PayloadConfirmationClaim): string {
  return payloadFingerprint({
    saveId: claim.saveId,
    workflowId: claim.workflowId,
    revision: claim.revision,
    oracleText: claim.oracleText,
    actionPayload: claim.actionPayload,
  });
}

export interface IssuedPayloadConfirmation {
  token: string;
  /** 过期时刻（毫秒时间戳），原样回给界面展示倒计时。 */
  expiresAt: number;
  /** 令牌绑定的确认指纹（与预览返回的 previewPayloadFp 相同）。 */
  payloadFp: string;
}

/**
 * 签发确认令牌（纯函数式：除读环境变量取密钥外无副作用）。
 *
 * @param now 签发时刻（毫秒），测试可注入以验证过期。
 */
export function issuePayloadConfirmation(
  claim: PayloadConfirmationClaim,
  now: number = Date.now(),
): IssuedPayloadConfirmation {
  const secret = requireSecret();
  const payloadFp = payloadConfirmationFingerprint(claim);
  const payload: ConfirmationTokenPayload = {
    v: PAYLOAD_CONFIRMATION_VERSION,
    u: claim.userId,
    s: claim.saveId,
    w: claim.workflowId,
    r: claim.revision,
    pfp: payloadFp,
    iat: now,
  };
  const bodyPart = toBase64Url(JSON.stringify(payload));
  const signaturePart = toBase64Url(sign(bodyPart, secret));
  return {
    token: `${bodyPart}.${signaturePart}`,
    expiresAt: now + PAYLOAD_CONFIRMATION_TTL_MS,
    payloadFp,
  };
}

/**
 * 校验确认令牌并核对 claim。
 *
 * 失败一律抛 `PayloadConfirmationError`：
 * - 未带 / 空串 → `CONFIRMATION_REQUIRED`
 * - 超长 / 结构坏 / 签名不符 / 版本不符 / claim 不符 / 未来时间戳异常 → `CONFIRMATION_INVALID`
 * - 签发超过 30 分钟 → `CONFIRMATION_EXPIRED`
 *
 * 校验顺序：先验签（不采信未验签的载荷），再查有效期，最后核对 claim。
 *
 * @param now 校验时刻（毫秒），测试可注入以验证过期。
 */
export function verifyPayloadConfirmation(
  claim: PayloadConfirmationClaim,
  token: string | null | undefined,
  now: number = Date.now(),
): { payloadFp: string; issuedAt: number; expiresAt: number } {
  if (typeof token !== "string" || token.trim().length === 0) {
    throw new PayloadConfirmationError(
      "CONFIRMATION_REQUIRED",
      "批准前必须确认拟执行内容（缺少确认令牌）。请先预览并确认，再批准。",
    );
  }
  if (token.length > PAYLOAD_CONFIRMATION_TOKEN_MAX_LENGTH) {
    throw new PayloadConfirmationError("CONFIRMATION_INVALID", "确认令牌不合法，请重新预览并确认。");
  }

  const secret = requireSecret();
  const parts = token.split(".");
  if (parts.length !== 2) {
    throw new PayloadConfirmationError("CONFIRMATION_INVALID", "确认令牌不合法，请重新预览并确认。");
  }
  const [bodyPart, signaturePart] = parts;
  if (!bodyPart || !signaturePart) {
    throw new PayloadConfirmationError("CONFIRMATION_INVALID", "确认令牌不合法，请重新预览并确认。");
  }

  let given: Buffer;
  try {
    given = Buffer.from(signaturePart, "base64url");
  } catch {
    throw new PayloadConfirmationError("CONFIRMATION_INVALID", "确认令牌不合法，请重新预览并确认。");
  }
  const expected = sign(bodyPart, secret);
  // 长度不等时 timingSafeEqual 会抛错，先挡掉；比较全程恒定时间。
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new PayloadConfirmationError("CONFIRMATION_INVALID", "确认令牌不合法，请重新预览并确认。");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bodyPart, "base64url").toString("utf8"));
  } catch {
    throw new PayloadConfirmationError("CONFIRMATION_INVALID", "确认令牌不合法，请重新预览并确认。");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new PayloadConfirmationError("CONFIRMATION_INVALID", "确认令牌不合法，请重新预览并确认。");
  }
  const payload = parsed as Partial<ConfirmationTokenPayload>;
  if (
    payload.v !== PAYLOAD_CONFIRMATION_VERSION ||
    typeof payload.u !== "string" ||
    typeof payload.s !== "string" ||
    typeof payload.w !== "string" ||
    typeof payload.pfp !== "string" ||
    typeof payload.iat !== "number" ||
    !Number.isFinite(payload.iat) ||
    typeof payload.r !== "number" ||
    !Number.isInteger(payload.r)
  ) {
    throw new PayloadConfirmationError("CONFIRMATION_INVALID", "确认令牌不合法，请重新预览并确认。");
  }

  // 签发时刻不能明显晚于当前时刻（防未来时间戳无限续期）；留 1 分钟时钟偏移容忍。
  const CLOCK_SKEW_MS = 60 * 1000;
  if (payload.iat > now + CLOCK_SKEW_MS) {
    throw new PayloadConfirmationError("CONFIRMATION_INVALID", "确认令牌不合法，请重新预览并确认。");
  }
  if (now > payload.iat + PAYLOAD_CONFIRMATION_TTL_MS) {
    throw new PayloadConfirmationError(
      "CONFIRMATION_EXPIRED",
      "确认已过期（有效期 30 分钟），请重新预览并确认拟执行内容。",
    );
  }

  // claim 全等：用户 / 存档 / 工作流 / revision / 载荷指纹任一不符即失效。
  if (
    payload.u !== claim.userId ||
    payload.s !== claim.saveId ||
    payload.w !== claim.workflowId ||
    payload.r !== claim.revision ||
    payload.pfp !== payloadConfirmationFingerprint(claim)
  ) {
    throw new PayloadConfirmationError(
      "CONFIRMATION_INVALID",
      "确认内容与当前草稿不一致（原文、提案或版本已变化），请重新预览并确认。",
    );
  }

  return {
    payloadFp: payload.pfp,
    issuedAt: payload.iat,
    expiresAt: payload.iat + PAYLOAD_CONFIRMATION_TTL_MS,
  };
}
