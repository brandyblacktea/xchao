import { eq } from "drizzle-orm";

import { getDb } from "@/db";
import { model as modelTable, provider as providerTable, taskRoute } from "@/db/schema";
import { KeyConfigError, KeyDecryptError, decryptKey, encryptKey, maskedFromStored } from "@/lib/crypto";
import { listModels, chat, ModelUnavailableError } from "@/ai/openai-compatible";
import { UnsafeBaseUrlError, parseSafeProviderBaseUrl } from "@/ai/url-guard";
import { apiUser, fail, ok } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import { TASK_KEYS } from "@/ai/runTask";
import { presetByKey } from "@/ai/presets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * /api/llm：provider / model / task_route 的读写与两步探测（SPEC §5.7 引导流程）。
 *
 * GET  列当前配置（**key 只回末四位**，明文永不出服务端）
 * POST op=provider      新增/更新服务商（含加密存 key）
 * POST op=probe         探测：列该商当前报告的模型 ID
 * POST op=model         新增/更新模型
 * POST op=probe_model   探测：测这个模型真能回话
 * POST op=route         把任务指向某模型（可一次指多个 taskKey）
 * POST op=delete_provider / delete_model
 *
 * 纪律（§5.12）：key 只在服务端；任何响应都不含明文 key；解不开时回 `keyBroken: true`，
 * 界面据此提示「去重填 API key」——不把底层「认证数据失败」甩给用户。
 */

function secret(): string {
  return process.env.APP_SECRET ?? "";
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 从 Drizzle / PG 异常链中提取 SQLSTATE 错误码（如唯一约束冲突 23505）。 */
function pgErrorCode(err: unknown): string | undefined {
  let cur: unknown = err;
  for (let depth = 0; depth < 5 && cur && typeof cur === "object"; depth += 1) {
    if ("code" in cur && typeof (cur as { code?: unknown }).code === "string") {
      return (cur as { code: string }).code;
    }
    cur = "cause" in cur ? (cur as { cause?: unknown }).cause : undefined;
  }
  return undefined;
}

export async function GET() {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const db = getDb();
  const providers = await db.select().from(providerTable).orderBy(providerTable.createdAt);
  const models = await db.select().from(modelTable).orderBy(modelTable.createdAt);
  const routes = await db.select().from(taskRoute).orderBy(taskRoute.taskKey);

  return ok({
    providers: providers.map((p) => ({
      id: p.id,
      name: p.name,
      kind: p.kind,
      /** 供应商品牌标识（google / xai / …），自定义为空 */
      preset: p.preset,
      baseUrl: p.baseUrl,
      enabled: p.enabled,
      hasKey: Boolean(p.apiKeyEncrypted),
      // 只给末四位；解不开给 null，并标 keyBroken，界面提示去重填
      keyMasked: maskedFromStored(p.apiKeyEncrypted, secret()),
      keyBroken: Boolean(p.apiKeyEncrypted) && maskedFromStored(p.apiKeyEncrypted, secret()) === null,
    })),
    models: models.map((m) => ({
      id: m.id,
      providerId: m.providerId,
      modelId: m.modelId,
      label: m.label,
      caps: m.caps,
      contextLen: m.contextLen,
      enabled: m.enabled,
    })),
    routes: routes.map((r) => ({
      taskKey: r.taskKey,
      primaryModelId: r.primaryModelId,
      fallbackModelId: r.fallbackModelId,
    })),
    taskKeys: TASK_KEYS,
    // 让界面能区分「没配」与「配了但坏了」
    appSecretSet: secret().length > 0,
  });
}

export async function POST(request: Request) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  let body: Record<string, any>;
  try {
    body = (await request.json()) as Record<string, any>;
  } catch {
    return fail(2, "请求体不是合法 JSON", 400);
  }
  const op = String(body.op ?? "");
  const db = getDb();

  try {
    switch (op) {
      case "provider": {
        const name = String(body.name ?? "").trim();
        const baseUrl = String(body.baseUrl ?? "").trim();
        if (!name) return fail(2, "服务商要有个名字", 400);
        // 严格解析并阻断本地/私网/云元数据/带 ?# 或内嵌凭证的地址（SSRF 防护）
        parseSafeProviderBaseUrl(baseUrl);

        // 品牌标识（SPEC §5.7：品牌与协议分开记）。空串视为自定义，存 null。
        const hasPreset = body.preset !== undefined;
        const preset = typeof body.preset === "string" && body.preset.trim() ? body.preset.trim() : null;
        if (preset && !presetByKey(preset)) return fail(2, `不认识的供应商预设：${preset}`, 400);

        const key = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
        const patch: Record<string, unknown> = { name, baseUrl, kind: "openai-compatible" };
        if (hasPreset || !body.id) {
          patch.preset = preset;
        }
        if (key) {
          // 只有真正填了新 key 才覆盖；留空表示"不改"
          patch.apiKeyEncrypted = encryptKey(key, secret());
        }
        if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);

        try {
          if (body.id !== undefined && body.id !== null && String(body.id) !== "") {
            const id = String(body.id).trim();
            if (!UUID_RE.test(id)) return fail(2, "服务商不存在", 404);
            const [updated] = await db
              .update(providerTable)
              .set(patch)
              .where(eq(providerTable.id, id))
              .returning();
            if (!updated) return fail(2, "服务商不存在", 404);
            return ok({ id: updated.id });
          }
          const [row] = await db
            .insert(providerTable)
            .values({ ...(patch as any), apiKeyEncrypted: (patch.apiKeyEncrypted as string) ?? null })
            .returning();
          return ok({ id: row!.id });
        } catch (err) {
          if (pgErrorCode(err) === "23505") {
            return fail(2, `已有同名服务商「${name}」`, 409);
          }
          throw err;
        }
      }

      case "probe": {
        // 引导第二步：测连通并列出该商当前报告的模型 ID
        const cfg = await providerConfig(body, db);
        const ids = await listModels(cfg, { signal: request.signal });
        return ok({ models: ids, count: ids.length });
      }

      case "model": {
        const providerId = String(body.providerId ?? "").trim();
        const modelId = String(body.modelId ?? "").trim();
        if (!providerId || !modelId) return fail(2, "要给 providerId 与 modelId", 400);
        if (!UUID_RE.test(providerId)) return fail(2, "服务商不存在", 404);
        let contextLen: number | null = null;
        if (body.contextLen !== undefined && body.contextLen !== null && String(body.contextLen).trim() !== "") {
          const parsedLen = Number(body.contextLen);
          if (!Number.isInteger(parsedLen) || parsedLen <= 0 || parsedLen > 100_000_000) {
            return fail(2, "contextLen 必须是正整数", 400);
          }
          contextLen = parsedLen;
        }
        const caps = (body.caps ?? { text: true }) as Record<string, unknown>;
        const values = {
          providerId,
          modelId,
          label: body.label ? String(body.label) : null,
          caps,
          contextLen,
          enabled: body.enabled === undefined ? true : Boolean(body.enabled),
        };
        if (body.id !== undefined && body.id !== null && String(body.id) !== "") {
          const id = String(body.id).trim();
          if (!UUID_RE.test(id)) return fail(2, "模型不存在", 404);
          const [updated] = await db.update(modelTable).set(values).where(eq(modelTable.id, id)).returning();
          if (!updated) return fail(2, "模型不存在", 404);
          return ok({ id: updated.id });
        }
        const [row] = await db
          .insert(modelTable)
          .values(values)
          .onConflictDoUpdate({ target: [modelTable.providerId, modelTable.modelId], set: values })
          .returning();
        return ok({ id: row!.id });
      }

      case "probe_model": {
        // 引导第四步：测这个模型真能回话
        const cfg = await providerConfig(body, db);
        const out = await chat(cfg, {
          model: String(body.modelId ?? ""),
          messages: [{ role: "user", content: "回一个字：好" }],
          temperature: 0,
          signal: request.signal,
        });
        return ok({ ok: true, model: out.model, ms: out.ms, sample: out.text.slice(0, 40) });
      }

      case "route": {
        const keys: string[] = Array.isArray(body.taskKeys) ? body.taskKeys : [body.taskKey];
        const primary = body.primaryModelId ? String(body.primaryModelId).trim() : null;
        const fallback = body.fallbackModelId ? String(body.fallbackModelId).trim() : null;
        if (primary && !UUID_RE.test(primary)) return fail(2, "主模型不存在", 400);
        if (fallback && !UUID_RE.test(fallback)) return fail(2, "备用模型不存在", 400);
        // 未提交某一侧表示保留；显式 null 才清除，避免换主模型时丢失备用配置。
        const patch = {
          ...(Object.hasOwn(body, "primaryModelId") ? { primaryModelId: primary } : {}),
          ...(Object.hasOwn(body, "fallbackModelId") ? { fallbackModelId: fallback } : {}),
        };
        if (Object.keys(patch).length === 0) return fail(2, "请指定要修改的主模型或备用模型", 400);
        for (const k of keys) {
          if (!k) continue;
          if (!(TASK_KEYS as readonly string[]).includes(k)) {
            return fail(2, `本期只接 ${TASK_KEYS.join("/")} 任务（${k} 尚未接入）`, 400);
          }
          await db
            .insert(taskRoute)
            .values({ taskKey: k, primaryModelId: primary, fallbackModelId: fallback })
            .onConflictDoUpdate({
              target: taskRoute.taskKey,
              set: patch,
            });
        }
        return ok({ taskKeys: keys });
      }

      case "delete_provider": {
        const id = String(body.id ?? "").trim();
        if (!id || !UUID_RE.test(id)) return fail(2, "服务商不存在", 404);
        const [deleted] = await db
          .delete(providerTable)
          .where(eq(providerTable.id, id))
          .returning();
        if (!deleted) return fail(2, "服务商不存在", 404);
        return ok({ deleted: deleted.id });
      }

      case "delete_model": {
        const id = String(body.id ?? "").trim();
        if (!id || !UUID_RE.test(id)) return fail(2, "模型不存在", 404);
        const [deleted] = await db.delete(modelTable).where(eq(modelTable.id, id)).returning();
        if (!deleted) return fail(2, "模型不存在", 404);
        return ok({ deleted: deleted.id });
      }

      default:
        return fail(2, `不认识的 op：${op}`, 400);
    }
  } catch (err) {
    if (err instanceof UnsafeBaseUrlError) return fail(2, err.message, 400);
    // 密钥解不开：明确告诉界面"去重填"，不把底层原因抛出去
    if (err instanceof KeyDecryptError) return fail(4, err.message, 200);
    if (err instanceof KeyConfigError) return fail(4, err.message, 200);
    if (err instanceof ModelUnavailableError) return fail(4, err.message, 200);
    return failFromError(err, { code: 1, area: "POST /api/llm" });
  }
}

/** 取一份可用的 provider 配置：要么给 id，要么给 baseUrl + apiKey（探测新填的）。 */
async function providerConfig(
  body: Record<string, any>,
  db: ReturnType<typeof getDb>,
): Promise<{ baseUrl: string; apiKey: string; name: string }> {
  const inlineKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
  const baseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
  if (baseUrl && inlineKey) {
    parseSafeProviderBaseUrl(baseUrl);
    return { baseUrl, apiKey: inlineKey, name: "probe" };
  }

  const id = String(body.providerId ?? body.id ?? "").trim();
  if (!id) throw new KeyConfigError("要么给 providerId，要么同时给 baseUrl 与新填的 key");
  if (!UUID_RE.test(id)) throw new KeyConfigError("服务商不存在");
  const [p] = await db.select().from(providerTable).where(eq(providerTable.id, id)).limit(1);
  if (!p) throw new KeyConfigError("服务商不存在");
  if (!p.apiKeyEncrypted) throw new KeyConfigError("这个服务商还没填 key");
  parseSafeProviderBaseUrl(p.baseUrl);
  return { baseUrl: p.baseUrl, apiKey: decryptKey(p.apiKeyEncrypted, secret()), name: p.name };
}
