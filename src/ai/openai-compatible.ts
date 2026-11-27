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

import crypto from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";

import { ambientSecrets, redactLog } from "@/lib/redact";

import {
  UnsafeBaseUrlError,
  createPinnedLookup,
  parseSafeProviderBaseUrl,
  resolveSafeOutboundTarget,
  type HostLookupFn,
  type ResolvedHostAddress,
} from "./url-guard";

const TIMEOUT_MS = 40_000;
const RETRIES = 1;
const RETRY_DELAY_MS = 250;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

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
 * 1. 经 `parseSafeProviderBaseUrl` 校验协议、禁 query/hash/内嵌凭证与本地私网地址；
 * 2. 去尾斜杠；
 * 3. 若已是「完整前缀」→ 原样拼 `path`；
 *    完整前缀 = 路径以 `/openai` 结尾，或以 `/vN`、`/vNbeta` 结尾。
 *    这条同时覆盖：Google（`/v1beta/openai`）、xAI（`/v1`）、
 *    OpenRouter（`/api/v1`）、智谱（`/api/paas/v4`）。
 * 4. 否则补 `/v1` 再拼（裸域名：OpenAI、DeepSeek、硅基流动这类）。
 *
 * 判据是「路径末段是不是版本段或 openai」，不是「URL 里出现过版本号」——
 * 智谱的末段是 `v4`，Google 的末段是 `openai`；只检查中间的版本片段并不可靠。
 */
export function apiUrl(baseUrl: string, path: string): string {
  const parsed = parseSafeProviderBaseUrl(baseUrl);
  const basePath = parsed.pathname.replace(/\/+$/, "");
  // 末段：版本段（v1 / v4 / v1beta）或 Google 的 openai
  const hasVersionSuffix = /\/(?:v\d+(?:beta|alpha)?|openai)$/i.test(basePath);
  const prefix = hasVersionSuffix ? basePath : `${basePath}/v1`;
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  return `${parsed.origin}${prefix}${cleanPath}`;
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

export interface PinnedHttpRequest {
  /** 完整目标 URL（保留原主机名与路径） */
  url: URL;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  /** 本次尝试已通过安全校验并绑定到连接的全部地址（非空） */
  addresses: readonly ResolvedHostAddress[];
  /** 去掉方括号的原主机名（供 TLS SNI 与证书主机名校验） */
  servername: string;
  /** 绑定到 node:http/https 的固定地址 lookup（绝不再触发系统 DNS） */
  lookup: net.LookupFunction;
  signal: AbortSignal;
  /** 调用方外部取消信号（用于区分主动取消与内部正文等待超时） */
  externalSignal?: AbortSignal;
}

export interface PinnedHttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  /** 非 2xx 响应若遇到正文解码失败、断流、提前关闭、超限或等待超时，保留状态码并记录安全原因 */
  bodyError?: string;
}

export type LlmConnector = (req: PinnedHttpRequest) => Promise<PinnedHttpResponse>;

export interface RequestGuardOptions {
  /** 调用方取消信号（客户端断连或外层取消时立即中止，不再重试） */
  signal?: AbortSignal;
  /** 可选注入 DNS 解析器（生产默认走 node:dns/promises） */
  lookup?: HostLookupFn;
  /** 可选注入底层连接器（生产默认走地址绑定的 node:http/https 连接器） */
  connector?: LlmConnector;
  /** 重试前退避毫秒数（默认 250ms；测试可设 0） */
  retryDelayMs?: number;
  /** 单次请求超时毫秒数（默认 40_000ms） */
  timeoutMs?: number;
}

function decodeResponseBody(buf: Buffer, contentEncodingHeader: string | string[] | undefined): string {
  const rawEncoding = Array.isArray(contentEncodingHeader)
    ? (contentEncodingHeader[0] ?? "")
    : (contentEncodingHeader ?? "");
  const encoding = rawEncoding.trim().toLowerCase();
  if (!encoding || encoding === "identity") {
    return buf.toString("utf8");
  }
  const decompressOpts = { maxOutputLength: MAX_RESPONSE_BYTES };
  if (encoding === "gzip" || encoding === "x-gzip") {
    return zlib.gunzipSync(buf, decompressOpts).toString("utf8");
  }
  if (encoding === "deflate") {
    return zlib.inflateSync(buf, decompressOpts).toString("utf8");
  }
  if (encoding === "br") {
    return zlib.brotliDecompressSync(buf, decompressOpts).toString("utf8");
  }
  return buf.toString("utf8");
}

/**
 * 默认出站连接器：使用原生 `node:http` / `node:https` 并将底层套接字连接固定在
 * 当次校验通过的 IP 地址列表（`lookup` + `agent: false`），同时保留原主机名的
 * `Host` 头与 TLS SNI/证书校验（`servername` + `rejectUnauthorized: true`），
 * 且永不自动跟随 3xx 重定向。
 */
export async function defaultPinnedConnector(req: PinnedHttpRequest): Promise<PinnedHttpResponse> {
  // 二次防御：即便直接调用连接器也强制使用复验后的固定地址 lookup，绝不信任外部传入的任意解析函数
  const pinnedLookup = createPinnedLookup(req.servername, req.addresses);

  if (req.signal.aborted) {
    const err = new Error("请求已取消");
    err.name = "AbortError";
    throw err;
  }

  const isHttps = req.url.protocol === "https:";
  const port = req.url.port ? Number(req.url.port) : isHttps ? 443 : 80;
  const bodyBuf = req.body !== undefined ? Buffer.from(req.body, "utf8") : undefined;
  const headers: Record<string, string> = {
    host: req.url.host,
    "accept-encoding": "gzip, deflate, br, identity",
    ...req.headers,
    ...(bodyBuf !== undefined ? { "content-length": String(bodyBuf.byteLength) } : {}),
  };

  return new Promise<PinnedHttpResponse>((resolve, reject) => {
    let settled = false;
    let receivedErrorStatus: number | null = null;
    let receivedErrorHeaders: Record<string, string | string[] | undefined> | null = null;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      req.signal.removeEventListener("abort", onAbort);
      fn();
    };

    const baseOpts: http.RequestOptions = {
      protocol: req.url.protocol,
      hostname: req.servername,
      port,
      path: `${req.url.pathname}${req.url.search}`,
      method: req.method,
      headers,
      // 禁止连接池复用，确保每次尝试（含重试）均经当次已验证的 pinnedLookup 建连
      agent: false,
      lookup: pinnedLookup,
    };

    const transportReq = isHttps
      ? https.request({
          ...baseOpts,
          servername: net.isIP(req.servername) === 0 ? req.servername : undefined,
          rejectUnauthorized: true,
        })
      : http.request(baseOpts);

    const onAbort = () => {
      const isExternalCancel = Boolean(req.externalSignal?.aborted);
      // 非外部取消（即内部等待超时）且已收到非 2xx HTTP 状态时，保留该状态交由上层按状态决定是否重试
      if (!isExternalCancel && receivedErrorStatus !== null) {
        const status = receivedErrorStatus;
        const resHeaders = receivedErrorHeaders ?? {};
        transportReq.destroy();
        finish(() => resolve({ status, headers: resHeaders, body: "", bodyError: "body_timeout" }));
        return;
      }
      const err = new Error(isExternalCancel ? "请求已取消" : "请求已取消或超时");
      err.name = "AbortError";
      transportReq.destroy(err);
      finish(() => reject(err));
    };
    req.signal.addEventListener("abort", onAbort, { once: true });

    transportReq.on("error", (err) => {
      const isExternalCancel = Boolean(req.externalSignal?.aborted);
      if (!isExternalCancel && receivedErrorStatus !== null) {
        const status = receivedErrorStatus;
        const resHeaders = receivedErrorHeaders ?? {};
        finish(() => resolve({ status, headers: resHeaders, body: "", bodyError: "body_parse_error" }));
        return;
      }
      finish(() => reject(err));
    });

    transportReq.on("response", (res) => {
      const status = res.statusCode ?? 0;
      const resHeaders: Record<string, string | string[] | undefined> = { ...res.headers };

      // 3xx 重定向绝不跟随、不继续读取正文，立刻中断交由上层拒收
      if (status >= 300 && status < 400) {
        res.destroy();
        finish(() => resolve({ status, headers: resHeaders, body: "" }));
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let ended = false;
      const isHttpErrorStatus = status < 200 || status >= 300;
      if (isHttpErrorStatus) {
        receivedErrorStatus = status;
        receivedErrorHeaders = resHeaders;
      }

      const resolveHttpStatusWithoutBody = (reason: string) => {
        finish(() => resolve({ status, headers: resHeaders, body: "", bodyError: reason }));
      };

      res.on("data", (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.byteLength;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          const err = new Error("上游响应体超过上限");
          res.destroy(isHttpErrorStatus ? undefined : err);
          if (isHttpErrorStatus) {
            resolveHttpStatusWithoutBody("oversized");
          } else {
            finish(() => reject(err));
          }
          return;
        }
        chunks.push(buf);
      });

      res.on("error", (err) => {
        if (isHttpErrorStatus) {
          resolveHttpStatusWithoutBody("stream_error");
        } else {
          finish(() => reject(err));
        }
      });

      res.on("close", () => {
        if (ended || settled) return;
        if (isHttpErrorStatus) {
          resolveHttpStatusWithoutBody("stream_closed");
        } else {
          finish(() => reject(new Error("上游响应流提前关闭")));
        }
      });

      res.on("end", () => {
        ended = true;
        try {
          const raw = Buffer.concat(chunks, totalBytes);
          const body = decodeResponseBody(raw, resHeaders["content-encoding"]);
          finish(() => resolve({ status, headers: resHeaders, body }));
        } catch (err) {
          if (isHttpErrorStatus) {
            resolveHttpStatusWithoutBody("decode_error");
          } else {
            finish(() => reject(err));
          }
        }
      });
    });

    if (bodyBuf !== undefined) {
      transportReq.write(bodyBuf);
    }
    transportReq.end();
  });
}

/** 共享底层传输入口（生产默认走系统 DNS 校验 + 地址绑定连接器；离线单测可按需替换）。 */
export const llmTransport: {
  lookup: HostLookupFn;
  connector: LlmConnector;
} = {
  lookup: (host, opts) => dnsLookup(host, opts),
  connector: defaultPinnedConnector,
};

/** 仅对临时性故障重试：408、429 与 5xx；400/401/403/404/422 与 3xx 绝不盲目重试。 */
export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function classifyHttpStatus(status: number): string {
  if (status >= 300 && status < 400) return `HTTP ${status}（上游重定向已拒绝）`;
  if (status === 401 || status === 403) return `HTTP ${status}（鉴权失败，请检查 API key）`;
  if (status === 404) return `HTTP ${status}（接口路径或模型不存在）`;
  if (status === 400 || status === 422) return `HTTP ${status}（请求参数被上游拒绝）`;
  if (status === 408) return `HTTP ${status}（上游请求超时）`;
  if (status === 429) return `HTTP ${status}（上游限流，请稍后重试）`;
  if (status >= 500) return `HTTP ${status}（上游服务暂时异常）`;
  return `HTTP ${status}`;
}

function buildCombinedSignal(external?: AbortSignal, timeoutMs = TIMEOUT_MS): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!external) return timeoutSignal;
  return AbortSignal.any([timeoutSignal, external]);
}

function makeAbortError(message: string): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

/**
 * 在单次尝试的取消/超时信号约束下执行 DNS 解析与 SSRF 校验：
 * 一旦外部取消或单次超时触发，立即停止等待并阻止迟到解析结果发起出站连接。
 */
async function resolveSafeOutboundTargetWithSignal(
  targetUrl: string,
  lookupFn: HostLookupFn,
  signal: AbortSignal,
  externalSignal?: AbortSignal,
): Promise<Awaited<ReturnType<typeof resolveSafeOutboundTarget>>> {
  if (signal.aborted) {
    throw makeAbortError(externalSignal?.aborted ? "请求已取消" : "请求超时");
  }

  const resolvePromise = resolveSafeOutboundTarget(targetUrl, lookupFn);
  // 防止信号提前中止后，迟到的 DNS 拒绝引发未捕获异常
  resolvePromise.catch(() => {});

  let onAbort: (() => void) | undefined;
  try {
    const abortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        reject(makeAbortError(externalSignal?.aborted ? "请求已取消" : "请求超时"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const resolved = await Promise.race([resolvePromise, abortPromise]);
    if (signal.aborted) {
      throw makeAbortError(externalSignal?.aborted ? "请求已取消" : "请求超时");
    }
    return resolved;
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 记录上游非 2xx 错误的安全元数据与引用 ID（R2：不把上游错误正文原文写入服务端日志，
 * 彻底规避已知凭证与形态脱敏规则重叠或截断边界引起的片段残留）。
 */
function logUpstreamFailure(
  area: string,
  providerName: string,
  status: number,
  rawBody: string,
  apiKey: string,
  bodyError?: string,
): string {
  const refId = crypto.randomBytes(4).toString("hex");
  const secrets = [apiKey, ...ambientSecrets()];
  console.error(
    `[llm-upstream][${area}][${refId}]`,
    redactLog(
      {
        provider: providerName,
        status,
        bodyLength: rawBody.length,
        ...(bodyError ? { bodyError } : {}),
      },
      secrets,
    ),
  );
  return refId;
}

/** 列该商当前报告的模型 ID（引导流程第二步）。 */
export async function listModels(cfg: ProviderConfig, opts: RequestGuardOptions = {}): Promise<string[]> {
  let targetUrl: string;
  try {
    targetUrl = apiUrl(cfg.baseUrl, "/models");
  } catch (err) {
    if (err instanceof UnsafeBaseUrlError) {
      throw new ModelUnavailableError(`列模型失败：${err.message}`);
    }
    throw err;
  }

  const lookupFn = opts.lookup ?? llmTransport.lookup;
  const connector = opts.connector ?? llmTransport.connector;
  let lastErr = "";
  const delayMs = opts.retryDelayMs ?? RETRY_DELAY_MS;

  for (let attempt = 0; attempt <= RETRIES; attempt += 1) {
    if (opts.signal?.aborted) {
      throw new ModelUnavailableError("列模型已取消");
    }
    const attemptSignal = buildCombinedSignal(opts.signal, opts.timeoutMs);
    try {
      // 首次与每次重试均在单次超时与外部取消约束下重新解析并绑定地址；迟到解析结果绝不发起连接
      const resolved = await resolveSafeOutboundTargetWithSignal(
        targetUrl,
        lookupFn,
        attemptSignal,
        opts.signal,
      );
      const pinnedLookup = createPinnedLookup(resolved.hostname, resolved.addresses);
      const res = await connector({
        url: resolved.url,
        method: "GET",
        headers: { authorization: `Bearer ${cfg.apiKey}` },
        addresses: resolved.addresses,
        servername: resolved.hostname,
        lookup: pinnedLookup,
        signal: attemptSignal,
        externalSignal: opts.signal,
      });
      if (res.status >= 300 && res.status < 400) {
        throw new ModelUnavailableError(`列模型失败：${classifyHttpStatus(res.status)}`);
      }
      if (res.status < 200 || res.status >= 300) {
        const refId = logUpstreamFailure("listModels", cfg.name, res.status, res.body, cfg.apiKey, res.bodyError);
        lastErr = `${classifyHttpStatus(res.status)} [ref:${refId}]`;
        if (!isRetryableHttpStatus(res.status) || attempt >= RETRIES) {
          break;
        }
        await sleepAbortable(delayMs, opts.signal);
        continue;
      }
      const body = JSON.parse(res.body) as { data?: { id?: string }[] };
      const ids = (body.data ?? []).map((m) => m.id).filter((x): x is string => Boolean(x));
      return [...new Set(ids)].sort();
    } catch (err) {
      if (err instanceof UnsafeBaseUrlError) {
        throw new ModelUnavailableError(`列模型失败：${err.message}`);
      }
      if (err instanceof ModelUnavailableError) throw err;
      if (opts.signal?.aborted) {
        throw new ModelUnavailableError("列模型已取消");
      }
      lastErr = err instanceof Error ? err.name : "请求异常";
      if (attempt < RETRIES) {
        await sleepAbortable(delayMs, opts.signal);
      }
    }
  }
  throw new ModelUnavailableError(`列模型失败：${lastErr}`);
}

export interface ChatOptions extends RequestGuardOptions {
  model: string;
  messages: ChatMessage[];
  /** 要结构化输出时传 true（能用服务商的 JSON mode 就用） */
  json?: boolean;
  temperature?: number;
}

/** 一次对话补全。失败抛 `ModelUnavailableError`（超时也归这里，对应退出码 4）。 */
export async function chat(cfg: ProviderConfig, opts: ChatOptions): Promise<ChatResult> {
  const started = Date.now();
  let targetUrl: string;
  try {
    targetUrl = apiUrl(cfg.baseUrl, "/chat/completions");
  } catch (err) {
    if (err instanceof UnsafeBaseUrlError) {
      throw new ModelUnavailableError(`模型调用失败（${err.message}）`);
    }
    throw err;
  }

  const lookupFn = opts.lookup ?? llmTransport.lookup;
  const connector = opts.connector ?? llmTransport.connector;
  let lastErr = "";
  const delayMs = opts.retryDelayMs ?? RETRY_DELAY_MS;
  const requestBody = JSON.stringify({
    model: opts.model,
    messages: opts.messages,
    temperature: opts.temperature ?? 0.7,
    ...(opts.json ? { response_format: { type: "json_object" } } : {}),
  });

  for (let attempt = 0; attempt <= RETRIES; attempt += 1) {
    if (opts.signal?.aborted) {
      throw new ModelUnavailableError("模型调用已取消");
    }
    const attemptSignal = buildCombinedSignal(opts.signal, opts.timeoutMs);
    try {
      // 首次与每次重试均在单次超时与外部取消约束下重新解析并绑定地址；迟到解析结果绝不发起连接
      const resolved = await resolveSafeOutboundTargetWithSignal(
        targetUrl,
        lookupFn,
        attemptSignal,
        opts.signal,
      );
      const pinnedLookup = createPinnedLookup(resolved.hostname, resolved.addresses);
      const res = await connector({
        url: resolved.url,
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${cfg.apiKey}`,
        },
        body: requestBody,
        addresses: resolved.addresses,
        servername: resolved.hostname,
        lookup: pinnedLookup,
        signal: attemptSignal,
        externalSignal: opts.signal,
      });

      if (res.status >= 300 && res.status < 400) {
        throw new ModelUnavailableError(`模型调用失败（${classifyHttpStatus(res.status)}）`);
      }

      if (res.status < 200 || res.status >= 300) {
        const refId = logUpstreamFailure("chat", cfg.name, res.status, res.body, cfg.apiKey, res.bodyError);
        lastErr = `${classifyHttpStatus(res.status)} [ref:${refId}]`;
        if (!isRetryableHttpStatus(res.status) || attempt >= RETRIES) {
          break;
        }
        await sleepAbortable(delayMs, opts.signal);
        continue;
      }

      const body = JSON.parse(res.body) as {
        model?: string;
        choices?: { message?: { content?: string } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const text = body.choices?.[0]?.message?.content ?? "";
      if (!text.trim()) {
        lastErr = "服务商返回了空内容";
        if (attempt < RETRIES) {
          await sleepAbortable(delayMs, opts.signal);
        }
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
      if (err instanceof UnsafeBaseUrlError) {
        throw new ModelUnavailableError(`模型调用失败（${err.message}）`);
      }
      if (err instanceof ModelUnavailableError) throw err;
      if (opts.signal?.aborted) {
        throw new ModelUnavailableError("模型调用已取消");
      }
      lastErr = err instanceof Error ? err.name : "请求异常";
      if (attempt < RETRIES) {
        await sleepAbortable(delayMs, opts.signal);
      }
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
