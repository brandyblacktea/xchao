/**
 * 「一句话生成个性与行事风格」的服务端逻辑（SPEC §4.9，D⑥ 工单）。
 *
 * 纪律：
 * - 只生成 persona 与 conduct 两段**草稿**，不写 `npc_card`、不写聊天/世界，
 *   也不自动保存；采用与保存仍走现有 PUT 与 `expectedUpdatedAt` 并发保护。
 * - 模型只走现有 `runTask({taskKey:"npc_chat", json:true})`，不新增任务键、
 *   不复制 provider 密钥、不绕开主备路由。
 * - 输入 brief 与输出两段都在这里做共享契约校验：空白、超长、非法 JSON、
 *   多余字段、空值一律拒绝，不静默截断；失败不产生半份「AI 结果」。
 * - 幂等复用 `withIdempotency`（锁外异步任务包装）：同键同载荷回放，
 *   同键改载荷 409，同键在途 409；失败时既有实现会清掉占位，允许同键重试。
 */

import { extractJson } from "@/ai/openai-compatible";
import {
  routeAvailability as realRouteAvailability,
  runTask as realRunTask,
  type RouteAvailability,
  type TaskInput,
  type TaskOutput,
} from "@/ai/runTask";
import { getDb, type Db } from "@/db";
import { payloadFingerprint } from "@/lib/api";
import { scopedIdempotencyKey, withIdempotency } from "@/engine-client/run";
import { PERSONA_LIMITS } from "@/lib/chat/persona-fields";
import { loadPersonaSnapshot } from "@/lib/chat/persona-store";
import { buildPersonaGeneratePrompt } from "@/prompts/persona-generate";

export interface PersonaDraft {
  persona: string;
  conduct: string;
}

/** 输入校验失败（400，前端错误应展示给玩家改输入）。 */
export class PersonaGenerateValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PersonaGenerateValidationError";
  }
}

/** 失败原因：客户端据此区分「去配置」「配置异常」「可重试」「输出无效」，不暴露服务商原文。 */
export type PersonaGenerateFailureReason =
  | "not_configured"
  | "config_unavailable"
  | "model_failed"
  | "invalid_output";

/** 没有配置「角色对话」主/备模型（唯一需要引导去设置页的情况）。 */
export class PersonaGenerateNotConfiguredError extends Error {
  readonly reason: PersonaGenerateFailureReason = "not_configured";
  constructor() {
    super("请先配置「角色对话」模型");
    this.name = "PersonaGenerateNotConfiguredError";
  }
}

/** 模型配置读取/解密异常（可重试；不等于「没配」，不引导重填 key）。 */
export class PersonaGenerateConfigError extends Error {
  readonly reason: PersonaGenerateFailureReason = "config_unavailable";
  constructor() {
    super("模型配置暂不可用，请稍后重试或检查设置");
    this.name = "PersonaGenerateConfigError";
  }
}

/** 模型调用失败/超时（可重试；不把服务商响应正文或底层异常带给客户端）。 */
export class PersonaGenerateModelError extends Error {
  readonly reason: PersonaGenerateFailureReason = "model_failed";
  constructor() {
    super("模型调用失败，请稍后重试");
    this.name = "PersonaGenerateModelError";
  }
}

/** 模型输出不可用（可重试，不给半份结果）。 */
export class PersonaGenerateOutputError extends Error {
  readonly reason: PersonaGenerateFailureReason = "invalid_output";
  constructor(message = "模型返回的人设草稿格式不合法，请重试") {
    super(message);
    this.name = "PersonaGenerateOutputError";
  }
}

/** trim 后的 brief：1–500 字（SPEC §4.9 / D⑥ 工单）。 */
export function normalizeBrief(raw: unknown): string {
  if (typeof raw !== "string") throw new PersonaGenerateValidationError("请用一句话描述角色");
  const brief = raw.trim();
  if (brief.length === 0) throw new PersonaGenerateValidationError("请用一句话描述角色");
  if (brief.length > PERSONA_LIMITS.brief) {
    throw new PersonaGenerateValidationError(`描述最多 ${PERSONA_LIMITS.brief} 字`);
  }
  return brief;
}

/**
 * 严格解析模型输出：只允许 persona / conduct 两个非空文本键，长度用
 * PERSONA_LIMITS；任何多余键、空值、超长或非字符串都拒绝，不截断。
 */
export function parsePersonaDraftOutput(raw: string): PersonaDraft {
  let parsed: unknown;
  try {
    parsed = extractJson(raw);
  } catch {
    throw new PersonaGenerateOutputError("模型返回的不是合法 JSON，请重试");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PersonaGenerateOutputError();
  }
  const keys = Object.keys(parsed as Record<string, unknown>).sort();
  if (keys.length !== 2 || keys[0] !== "conduct" || keys[1] !== "persona") {
    throw new PersonaGenerateOutputError("模型返回了多余的字段，请重试");
  }
  const record = parsed as Record<string, unknown>;
  const persona = typeof record.persona === "string" ? record.persona.trim() : "";
  const conduct = typeof record.conduct === "string" ? record.conduct.trim() : "";
  if (!persona || !conduct) throw new PersonaGenerateOutputError("模型返回的人设草稿为空，请重试");
  if (persona.length > PERSONA_LIMITS.persona) {
    throw new PersonaGenerateOutputError(`模型返回的个性超过 ${PERSONA_LIMITS.persona} 字，请重试`);
  }
  if (conduct.length > PERSONA_LIMITS.conduct) {
    throw new PersonaGenerateOutputError(`模型返回的行事风格超过 ${PERSONA_LIMITS.conduct} 字，请重试`);
  }
  return { persona, conduct };
}

export type PersonaGenerateRunTask = (input: TaskInput) => Promise<TaskOutput>;
export type PersonaGenerateRouteAvailability = () => Promise<RouteAvailability>;

export interface GeneratePersonaDraftInput {
  saveId: string;
  userId: string;
  /** 稳定人物键（stableId，旧档用 `legacy:<姓名>`）；用于幂等作用域 */
  characterKey: string;
  /** 角色卡姓名（由路由用 resolvePersonaTarget 校验后传入） */
  characterName: string;
  brief: string;
  /** 原始 Idempotency-Key；路由已强制必填 */
  idempotencyKey: string;
  db?: Db;
  /** 可注入 runTask，便于测试；默认现有主备路由 */
  runTask?: PersonaGenerateRunTask;
  /** 可注入路由可用性三态，用于区分未配置 / 配置异常 / 调用失败 */
  routeAvailability?: PersonaGenerateRouteAvailability;
}

/**
 * 生成两段草稿；成功返回纯草稿与是否幂等回放。**不写任何角色卡/聊天/世界。**
 */
export async function generatePersonaDraft(
  input: GeneratePersonaDraftInput,
): Promise<{ draft: PersonaDraft; replayed: boolean }> {
  const brief = normalizeBrief(input.brief);
  if (!input.idempotencyKey.trim()) {
    throw new PersonaGenerateValidationError("写接口必须带 Idempotency-Key");
  }
  const db = input.db ?? getDb();
  const runTask = input.runTask ?? realRunTask;
  const checkRoute = input.routeAvailability ?? (() => realRouteAvailability("npc_chat"));
  const fingerprint = payloadFingerprint({
    domain: "persona-generate",
    saveId: input.saveId,
    characterKey: input.characterKey,
    brief,
  });
  const scopedKey = scopedIdempotencyKey(
    "drafts",
    input.userId,
    input.saveId,
    `persona-generate:${input.characterKey}:${input.idempotencyKey}`,
  );

  return withIdempotency(
    scopedKey,
    input.userId,
    async () => {
      // 先区分「没配模型」与「配了但调用失败」：前者给设置入口，后者给重试；
      // 两者都只返回稳定安全提示，不透传服务商响应/异常。
      const availability = await checkRoute();
      if (availability === "not_configured") throw new PersonaGenerateNotConfiguredError();
      if (availability === "config_error") throw new PersonaGenerateConfigError();
      // 只读当前两段草稿作参考；不拼私聊、不拼世界文件、不写库。
      const snapshot = await loadPersonaSnapshot(input.saveId, input.characterName, db);
      const prompt = buildPersonaGeneratePrompt({
        name: input.characterName,
        existing: {
          persona: snapshot.values.persona,
          conduct: snapshot.values.conduct,
        },
        brief,
      });
      let output: TaskOutput;
      try {
        output = await runTask({
          taskKey: "npc_chat",
          system: prompt.system,
          user: prompt.user,
          json: true,
          saveId: input.saveId,
          userId: input.userId,
        });
      } catch {
        // 原始异常/服务商响应正文可能含密钥、端点或内部细节：只抛稳定提示。
        throw new PersonaGenerateModelError();
      }
      return parsePersonaDraftOutput(output.text);
    },
    db,
    fingerprint,
  ).then(({ replayed, value }) => ({ draft: value, replayed }));
}
