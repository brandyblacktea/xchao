import { eq } from "drizzle-orm";

import { getDb } from "@/db";
import { model as modelTable, provider as providerTable, taskRoute } from "@/db/schema";
import { KeyConfigError, KeyDecryptError, decryptKey } from "@/lib/crypto";

import {
  ModelUnavailableError,
  chat,
  type ChatMessage,
  type ChatResult,
  type ProviderConfig,
} from "./openai-compatible";
import { recordUsage } from "./usage";

/**
 * 任务路由（SPEC §5.7）：**业务代码只认 taskKey，不认具体模型**。
 *
 * 所有模型调用一律走这里，不在业务代码里创建 provider 实例。职责：
 * 1. 从 `task_route` 查该 taskKey 的主模型与备用模型（模型 ID 一律来自数据库，
 *    不在代码里写死）。
 * 2. 主模型失败**自动切备用**。
 * 3. 每次调用记 `llm_usage`（玩家自带 key 后不按美元计费或预算拦截，`cost_usd` 为预留字段，固定落 `"0"`，见 SPEC §5.7、§5.9）。
 * 4. 没配路由时抛 `ModelUnavailableError`（对应退出码 4）——调用方据此降级：
 *    解析退回本地正则、旬报退回模板。**无 key 时整条链仍要能下旨**（§1.4）。
 */

/**
 * 已接通的任务键（SPEC §5.7 任务清单里本期可配的那些）。
 *
 * - `parse`／`report`／`open_parse`：W3 已接。
 * - `npc_chat`：玩家与角色**聊天**（P0 做配置，P2-1 已接真实单聊调用）。
 * - `npc_reply`：角色**回奏**。与聊天是两回事——回奏是剧情事件里的应答，
 *   聊天是玩家主动找某人说话。两者必须能分别选模型，界面上也要分开标注。
 * - `meeting_summary`：会议发言整理成可追溯纪要与决议候选（P2-2）。
 * - `director`：单聊「导演提示」生成；未配置时调用方回退到 `npc_chat`（SPEC §4.9）。
 *
 * 其余 taskKey（`edict_draft`／`story_interpret`／`portrait_state`／`npc_zou`／
 * `piao`／`pihong`／`memory_summarize`／`roster_compile`）在 SPEC 表里，
 * 但还没有调用方，留到对应期再加——不把「留表」当作可用。
 */
export const TASK_KEYS = [
  "parse",
  "report",
  "open_parse",
  "npc_chat",
  "npc_reply",
  "meeting_summary",
  "story_interpret",
  "director",
] as const;
export type TaskKey = (typeof TASK_KEYS)[number];

export interface TaskInput {
  taskKey: TaskKey;
  system: string;
  user: string;
  json?: boolean;
  temperature?: number;
  saveId?: string | null;
  userId?: string | null;
  /** 可选取消信号：客户端断连或调用方中止时透传至底层请求，且不再切备用模型 */
  signal?: AbortSignal;
}

export interface TaskOutput extends ChatResult {
  providerName: string;
  /** 是否走了备用模型 */
  fallback: boolean;
}

interface Resolved {
  provider: ProviderConfig;
  modelId: string;
  modelRowId: string;
}

function appSecret(): string {
  return process.env.APP_SECRET ?? "";
}

/**
 * 一条路由的解析结果。
 *
 * `keyBroken` 记录「这条路上的 provider 存在、但 key 解不开」——**不能直接抛**：
 * 主 provider 换过 APP_SECRET 就把整条任务打断，备用模型明明可以用却永远轮不上，
 * 「主失败了自动切备用」这条降级链等于没有。所以降级为 null 继续往下走，
 * 但把这个原因带出去，让调用方在**全都不可用**时给对人话（「去重填 API key」
 * 而不是「模型出错」）。
 */
interface ResolveResult {
  primary: Resolved | null;
  fallback: Resolved | null;
  /** 有 provider 但 key 解不开时的原始错误（优先报这个原因） */
  keyBroken: KeyDecryptError | KeyConfigError | null;
}

/**
 * 从解析结果决定试哪几条路，以及全都不行时该报什么。
 *
 * 抽成纯函数是为了能单测——这段判断正是「主备降级」的核心契约：
 * 一条路解析失败**不能**把另一条也带下水。
 */
export function planAttempts(r: ResolveResult): {
  attempts: { resolved: Resolved; isFallback: boolean }[];
  /** 全都不行时要抛的错（null 表示有路可试） */
  error: Error | null;
} {
  const attempts: { resolved: Resolved; isFallback: boolean }[] = [];
  if (r.primary) attempts.push({ resolved: r.primary, isFallback: false });
  if (r.fallback) attempts.push({ resolved: r.fallback, isFallback: true });

  if (attempts.length > 0) return { attempts, error: null };
  // 全都不可用时，优先报「key 解不开」——那才是能修的原因；
  // 只说「还没配模型」会把人引去重填一个其实填过的 provider。
  if (r.keyBroken) return { attempts, error: r.keyBroken };
  return {
    attempts,
    error: new ModelUnavailableError("该任务还没配模型（去设置页添加 provider 与模型，并把该任务指向它）"),
  };
}

/** 查该 taskKey 的主/备模型，并解出 provider 的 key。 */
async function resolveRoute(taskKey: TaskKey): Promise<ResolveResult> {
  const db = getDb();
  const [route] = await db.select().from(taskRoute).where(eq(taskRoute.taskKey, taskKey)).limit(1);
  if (!route) return { primary: null, fallback: null, keyBroken: null };

  let keyBroken: KeyDecryptError | KeyConfigError | null = null;

  const load = async (modelRowId: string | null): Promise<Resolved | null> => {
    if (!modelRowId) return null;
    const [m] = await db.select().from(modelTable).where(eq(modelTable.id, modelRowId)).limit(1);
    if (!m || !m.enabled) return null;
    const [p] = await db.select().from(providerTable).where(eq(providerTable.id, m.providerId)).limit(1);
    if (!p || !p.enabled) return null;
    if (!p.apiKeyEncrypted) return null; // 没填 key 的 provider 等于没配

    let apiKey: string;
    try {
      apiKey = decryptKey(p.apiKeyEncrypted, appSecret());
    } catch (err) {
      if (err instanceof KeyDecryptError || err instanceof KeyConfigError) {
        // 记下原因，但**不让它打断整条路由**——另一条路可能好好的。
        keyBroken ??= err;
        return null;
      }
      throw err;
    }
    return {
      provider: { baseUrl: p.baseUrl, apiKey, name: p.name },
      modelId: m.modelId,
      modelRowId: m.id,
    };
  };

  const primary = await load(route.primaryModelId);
  const fallback = await load(route.fallbackModelId);
  return { primary, fallback, keyBroken };
}

/** 跑一个任务。主模型失败自动切备用；都失败抛 `ModelUnavailableError`。 */
export async function runTask(input: TaskInput): Promise<TaskOutput> {
  const resolved = await resolveRoute(input.taskKey);
  const { attempts, error } = planAttempts(resolved);
  if (error) throw error;

  const messages: ChatMessage[] = [
    { role: "system", content: input.system },
    { role: "user", content: input.user },
  ];

  let lastErr: unknown = null;
  for (const { resolved, isFallback } of attempts) {
    if (input.signal?.aborted) {
      throw new ModelUnavailableError("模型调用已取消");
    }
    const started = Date.now();
    try {
      const out = await chat(resolved.provider, {
        model: resolved.modelId,
        messages,
        json: input.json,
        temperature: input.temperature,
        signal: input.signal,
      });
      await recordUsage({
        saveId: input.saveId,
        userId: input.userId,
        stage: input.taskKey,
        model: out.model,
        tokensIn: out.inputTokens,
        tokensOut: out.outputTokens,
        ms: out.ms,
        ok: true,
      });
      return { ...out, providerName: resolved.provider.name, fallback: isFallback };
    } catch (err) {
      lastErr = err;
      await recordUsage({
        saveId: input.saveId,
        userId: input.userId,
        stage: input.taskKey,
        model: resolved.modelId,
        ms: Date.now() - started,
        ok: false,
      });
      if (input.signal?.aborted) {
        throw new ModelUnavailableError("模型调用已取消");
      }
    }
  }

  if (lastErr instanceof ModelUnavailableError) throw lastErr;
  throw new ModelUnavailableError(
    `模型不可用：${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
  );
}

/**
 * 模型路由可用性的三态（D⑥″ R3）：
 * - configured：至少一条路由能解出 provider 与 key；
 * - not_configured：确实没有可用配置（没有路由/模型、没填 key）；
 * - config_error：读配置或解钥失败（DB 异常、APP_SECRET 变更等），可重试。
 *
 * 只回状态，不泄漏任何配置细节；不改变 `runTask` 的主/备选择逻辑。
 */
export type RouteAvailability = "configured" | "not_configured" | "config_error";

export async function routeAvailability(taskKey: TaskKey): Promise<RouteAvailability> {
  try {
    const { primary, fallback, keyBroken } = await resolveRoute(taskKey);
    if (primary || fallback) return "configured";
    if (keyBroken) return "config_error";
    return "not_configured";
  } catch {
    return "config_error";
  }
}

/** 配置是否可用（设置页与降级判定用）。只回布尔，不泄漏任何细节。 */
export async function hasRoute(taskKey: TaskKey): Promise<boolean> {
  try {
    const { primary, fallback } = await resolveRoute(taskKey);
    return Boolean(primary || fallback);
  } catch {
    return false;
  }
}
