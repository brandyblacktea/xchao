/**
 * `openai-compatible` 形状的服务商客户端（SPEC §5.7：现只支持这一种）。
 *
 * 接入前已按工单要求核对过线上真实端点（2026-10-28 实测）：
 * - `GET  {base}/v1/models`            → 列模型
 * - `POST {base}/v1/chat/completions`  → 对话补全
 * - DeepSeek：`api.deepseek.com` 带不带 `/v1` 都收（打的是同一路由，401 是鉴权失败
 *   而非 404），故这里统一补 `/v1`，与 OpenAI 本家、月之暗面、智谱、硅基流动、
 *   OpenRouter 一致。
 *
 * 三条纪律（§5.12）：
 * - **key 只在服务端**；返回体一律不含 key。
 * - 错误信息里**抹掉 key**：服务商常回显 key 末四位，原样透传等于泄漏。
 * - 超时 40s、重试 1 次（§5.7「调用约定」）。
 */

import { redactLog } from "@/lib/redact";

const TIMEOUT_MS = 40_000;
const RETRIES = 1;

export interface ProviderConfig {
  baseUrl: string;
  apiKey: string;
  /** 显示用名，只进日志与库 */
  name: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatResult {
  text: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  ms: number;
}

/** 模型不可用 → 界面提示「钦天监推演未成」，对应退出码 4。 */
export class ModelUnavailableError extends Error {
  readonly code = 4;
  constructor(message: string) {
    super(message);
    this.name = "ModelUnavailableError";
  }
}

/**
 * 把 `base_url` 与接口路径拼成完整 URL。
 *
 * 现行实现是「不以 `/vN` 结尾就补 `/v1`」，这对 Google 是错的：
 * 它的 OpenAI 兼容根地址是 `https://generativelanguage.googleapis.com/v1beta/openai/`，
 * 结尾是 `openai` 而不是 `/vN`，于是会被补成
 * `…/v1beta/openai/v1/chat/completions` —— 多了一层版本段。
 *
 * 现在的规则按顺序（顺序不能换）：
 * 1. 去尾斜杠；
 * 2. 若已是「完整前缀」→ 原样拼 `path`；
 *    完整前缀 = 路径以 `/openai` 结尾，或以 `/vN`、`/vNbeta` 结尾。
 *    这条同时覆盖：Google（`/v1beta/openai`）、xAI（`/v1`）、
 *    OpenRouter（`/api/v1`）、智谱（`/api/paas/v4`）。
 * 3. 否则补 `/v1` 再拼（裸域名：OpenAI、DeepSeek、硅基流动这类）。
 *
 * 判据是「路径末段是不是版本段或 openai」，不是「URL 里出现过版本号」——
 * 智谱的末段是 `v4`，Google 的末段是 `openai`；只检查中间的版本片段并不可靠。
 */
export function apiUrl(baseUrl: string, path: string): string {
  const base = baseUrl.trim().replace(/\/+$/, "");
  // 末段：版本段（v1 / v4 / v1beta）或 Google 的 openai
  const hasVersionSuffix = /\/(?:v\d+(?:beta|alpha)?|openai)$/i.test(base);
  const prefix = hasVersionSuffix ? base : `${base}/v1`;
  return `${prefix}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * 错误正文里抹掉 key（服务商常回显末四位）。
 *
 * 现在委托给共享的 `redactLog`（`src/lib/redact.ts`）：本模块原先自己实现了一份
 * 「整串替换 + 抹末四位」，只覆盖 sk- 形态；而服务商 401 正文里还可能带
 * `Bearer …`、连接串口令等其他凭证形状。留两份实现迟早漂。
 *
 * 保留这个导出名是因为调用方与测试都按它写的，签名不变。
 */
export function redact(text: string, apiKey: string): string {
  return redactLog(text, [apiKey]);
}

/** 列该商当前报告的模型 ID（引导流程第二步）。 */
export async function listModels(cfg: ProviderConfig): Promise<string[]> {
  let lastErr = "";
  for (let attempt = 0; attempt <= RETRIES; attempt += 1) {
    try {
      const res = await fetch(apiUrl(cfg.baseUrl, "/models"), {
        headers: { authorization: `Bearer ${cfg.apiKey}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) {
        lastErr = `HTTP ${res.status}：${redact(await res.text().catch(() => ""), cfg.apiKey)}`;
        continue;
      }
      const body = (await res.json()) as { data?: { id?: string }[] };
      const ids = (body.data ?? []).map((m) => m.id).filter((x): x is string => Boolean(x));
      return [...new Set(ids)].sort();
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
  }
  throw new ModelUnavailableError(`列模型失败：${lastErr}`);
}

export interface ChatOptions {
  model: string;
  messages: ChatMessage[];
  /** 要结构化输出时传 true（能用服务商的 JSON mode 就用） */
  json?: boolean;
  temperature?: number;
}

/** 一次对话补全。失败抛 `ModelUnavailableError`（超时也归这里，对应退出码 4）。 */
export async function chat(cfg: ProviderConfig, opts: ChatOptions): Promise<ChatResult> {
  const started = Date.now();
  let lastErr = "";

  for (let attempt = 0; attempt <= RETRIES; attempt += 1) {
    try {
      const res = await fetch(apiUrl(cfg.baseUrl, "/chat/completions"), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify({
          model: opts.model,
          messages: opts.messages,
          temperature: opts.temperature ?? 0.7,
          ...(opts.json ? { response_format: { type: "json_object" } } : {}),
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });

      if (!res.ok) {
        lastErr = `HTTP ${res.status}：${redact(await res.text().catch(() => ""), cfg.apiKey)}`;
        continue;
      }

      const body = (await res.json()) as {
        model?: string;
        choices?: { message?: { content?: string } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const text = body.choices?.[0]?.message?.content ?? "";
      if (!text.trim()) {
        lastErr = "服务商返回了空内容";
        continue;
      }
      return {
        text: text.trim(),
        model: body.model ?? opts.model,
        inputTokens: body.usage?.prompt_tokens ?? null,
        outputTokens: body.usage?.completion_tokens ?? null,
        ms: Date.now() - started,
      };
    } catch (err) {
      lastErr = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    }
  }
  throw new ModelUnavailableError(`模型调用失败（${lastErr}）`);
}

/** 取第一个 JSON 对象（照 `play.extract_json`；模型常会包一层说明文字）。 */
export function extractJson(text: string): unknown {
  const m = /\{[\s\S]*\}/.exec(text);
  if (!m) throw new Error("模型未给出 JSON");
  try {
    return JSON.parse(m[0]);
  } catch {
    throw new Error("模型给出的 JSON 不合法");
  }
}
