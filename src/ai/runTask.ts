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
 * 3. 每次调用记 `llm_usage`。
 * 4. 没配路由时抛 `ModelUnavailableError`（对应退出码 4）——调用方据此降级：
 *    解析退回本地正则、旬报退回模板。**无 key 时整条链仍要能下旨**（§1.4）。
 */

/** 本期只接这三个；其余留表（工单 §1.2）。 */
export const TASK_KEYS = ["parse", "report", "open_parse"] as const;
export type TaskKey = (typeof TASK_KEYS)[number];

export interface TaskInput {
  taskKey: TaskKey;
  system: string;
  user: string;
  json?: boolean;
  temperature?: number;
  saveId?: string | null;
  userId?: string | null;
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

/** 查该 taskKey 的主/备模型，并解出 provider 的 key。 */
async function resolveRoute(taskKey: TaskKey): Promise<{ primary: Resolved | null; fallback: Resolved | null }> {
  const db = getDb();
  const [route] = await db.select().from(taskRoute).where(eq(taskRoute.taskKey, taskKey)).limit(1);
  if (!route) return { primary: null, fallback: null };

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
        // 解不开就当这条路不通，让调用方降级；错误类型别在这里吞掉语义，
        // 但要把它带上去，界面才知道该提示「去重填 API key」而不是「模型出错」
        throw err;
      }
      throw err;
    }
    return {
      provider: { baseUrl: p.baseUrl, apiKey, name: p.name },
      modelId: m.modelId,
      modelRowId: m.id,
    };
  };

  return { primary: await load(route.primaryModelId), fallback: await load(route.fallbackModelId) };
}

/** 跑一个任务。主模型失败自动切备用；都失败抛 `ModelUnavailableError`。 */
export async function runTask(input: TaskInput): Promise<TaskOutput> {
  const { primary, fallback } = await resolveRoute(input.taskKey);
  if (!primary && !fallback) {
    throw new ModelUnavailableError(
      `任务 ${input.taskKey} 还没配模型（去设置页添加 provider 与模型，并把该任务指向它）`,
    );
  }

  const messages: ChatMessage[] = [
    { role: "system", content: input.system },
    { role: "user", content: input.user },
  ];

  const attempts: { resolved: Resolved; isFallback: boolean }[] = [];
  if (primary) attempts.push({ resolved: primary, isFallback: false });
  if (fallback) attempts.push({ resolved: fallback, isFallback: true });

  let lastErr: unknown = null;
  for (const { resolved, isFallback } of attempts) {
    const started = Date.now();
    try {
      const out = await chat(resolved.provider, {
        model: resolved.modelId,
        messages,
        json: input.json,
        temperature: input.temperature,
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
    }
  }

  if (lastErr instanceof ModelUnavailableError) throw lastErr;
  throw new ModelUnavailableError(
    `模型不可用：${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
  );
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
