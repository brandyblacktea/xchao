"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { PRESETS, listSummary, presetByKey, switchPreset } from "@/ai/presets";

/**
 * 模型设置（SPEC §5.7 引导流程）。
 *
 * 四步，与 SPEC 一字对应：
 * 1. 添加 provider（填 base_url 与 key）；
 * 2. **测连通并列出该商当前报告的模型 ID**；
 * 3. 填模型与能力；
 * 4. **测这个模型真能回话** → 可一键把文本类任务全指向它。
 *
 * key 的纪律（§5.12）：填进去只发一次，之后服务端只回**末四位**。
 * `keyBroken` 为真时提示「去重填 API key」——那说明 `APP_SECRET` 换过了。
 */

interface ProviderRow {
  id: string;
  name: string;
  kind: string;
  baseUrl: string;
  enabled: boolean;
  hasKey: boolean;
  keyMasked: string | null;
  keyBroken: boolean;
}

interface ModelRow {
  id: string;
  providerId: string;
  modelId: string;
  label: string | null;
  caps: Record<string, unknown>;
  contextLen: number | null;
  enabled: boolean;
}

interface RouteRow {
  taskKey: string;
  primaryModelId: string | null;
  fallbackModelId: string | null;
}

interface Config {
  providers: ProviderRow[];
  models: ModelRow[];
  routes: RouteRow[];
  taskKeys: string[];
  appSecretSet: boolean;
}

/**
 * 任务显示名。**聊天与回奏必须分开标注**（SPEC §5.7、需求对照 R04）：
 * `npc_chat` 是玩家主动找某人说话，`npc_reply` 是剧情事件里的应答，
 * 两者的选型诉求不同（聊天要像那个人，回奏要在事件里接得上）。
 */
const TASK_LABEL: Record<string, string> = {
  parse: "解析旨意",
  report: "写旬报",
  open_parse: "开放旨意拆解",
  npc_chat: "角色对话（玩家找角色聊天）",
  npc_reply: "角色回奏（剧情中的应答）",
  meeting_summary: "会议纪要（发言整理与决议候选）",
};

export function LlmSettings() {
  const [cfg, setCfg] = useState<Config | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [probedFor, setProbedFor] = useState<string | null>(null);
  const [probed, setProbed] = useState<string[] | null>(null);
  const [pickedModel, setPickedModel] = useState("");
  const probeRevision = useRef(0);

  /** 当前选中的供应商预设（R02）。'' 表示还没选 */
  const [presetKey, setPresetKey] = useState("");

  /** 已登记模型列表的折叠（R03）。默认展开 */
  const [showRegistered, setShowRegistered] = useState(true);
  /** 探测结果列表的折叠（R03）。默认收起——可能上百条 */
  const [showProbed, setShowProbed] = useState(false);

  /**
   * 换供应商：地址跟着换，**key 与上次探测结果必须清掉**
   * （R02 验收：「切换不能带入上一个供应商的 key 或过期探测结果」）。
   *
   * 逻辑走 `switchPreset` 纯函数（已单测），这里只负责把 state 铺开。
   */
  function applyPreset(nextKey: string): void {
    probeRevision.current += 1;
    const next = switchPreset(
      {
        preset: presetKey,
        name,
        baseUrl,
        apiKey,
        probed,
        probedFor,
        pickedModel,
      },
      nextKey,
    );
    setPresetKey(next.preset);
    setName(next.name);
    setBaseUrl(next.baseUrl);
    setApiKey(next.apiKey);
    setProbed(next.probed);
    setProbedFor(next.probedFor);
    setPickedModel(next.pickedModel);
    setShowProbed(false);
  }

  const reload = useCallback(async (): Promise<void> => {
    const res = await fetch("/api/llm");
    const body = (await res.json()) as { ok: boolean; data?: Config; error?: string };
    if (body.ok && body.data) setCfg(body.data);
    else setMsg({ kind: "err", text: body.error ?? "读取设置失败" });
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function post(payload: Record<string, unknown>, label: string): Promise<Record<string, any> | null> {
    setBusy(label);
    setMsg(null);
    try {
      const res = await fetch("/api/llm", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = (await res.json()) as { ok: boolean; data?: Record<string, any>; error?: string };
      if (!body.ok) {
        setMsg({ kind: "err", text: body.error ?? "操作失败" });
        return null;
      }
      await reload();
      return body.data ?? {};
    } catch (err) {
      setMsg({ kind: "err", text: err instanceof Error ? err.message : String(err) });
      return null;
    } finally {
      setBusy(null);
    }
  }

  async function probe(): Promise<void> {
    const revision = ++probeRevision.current;
    const data = await post({ op: "probe", baseUrl, apiKey }, "probe");
    if (data && revision === probeRevision.current) {
      setPickedModel("");
      setProbed(data.models as string[]);
      setShowProbed(false);
      setProbedFor(null); // 新探测的结果先挂在这张表单下面
      setMsg({ kind: "ok", text: `连通成功，该商报告 ${data.count} 个模型` });
    }
  }

  async function saveProvider(): Promise<void> {
    const data = await post({ op: "provider", name, baseUrl, apiKey, preset: presetKey }, "provider");
    if (data) {
      setMsg({ kind: "ok", text: "服务商已保存（key 只以密文入库，此后只显示末四位）" });
      setApiKey("");
    }
  }

  async function probeProvider(p: ProviderRow): Promise<void> {
    const revision = ++probeRevision.current;
    const data = await post({ op: "probe", providerId: p.id }, "probe");
    if (data && revision === probeRevision.current) {
      setProbed(data.models as string[]);
      setShowProbed(false);
      setProbedFor(p.id);
      setPickedModel("");
      setMsg({ kind: "ok", text: `${p.name}：报告 ${data.count} 个模型` });
    }
  }

  async function probeModel(providerId: string, modelId: string): Promise<void> {
    const data = await post({ op: "probe_model", providerId, modelId }, "probe_model");
    if (data) setMsg({ kind: "ok", text: `该模型能回话（${data.ms}ms，回「${data.sample}」）` });
  }

  async function addModel(providerId: string, modelId: string): Promise<void> {
    if (!modelId) return;
    const data = await post(
      { op: "model", providerId, modelId, caps: { text: true, json_schema: true } },
      "model",
    );
    if (data) setMsg({ kind: "ok", text: `已登记模型 ${modelId}` });
  }

  async function routeAll(modelId: string): Promise<void> {
    const data = await post({ op: "route", taskKeys: cfg?.taskKeys ?? [], primaryModelId: modelId }, "route");
    if (data) {
      setMsg({ kind: "ok", text: `已把 ${(data.taskKeys as string[]).join(" / ")} 都指向该模型` });
    }
  }

  async function setRoute(taskKey: string, modelId: string, side: "primaryModelId" | "fallbackModelId"): Promise<void> {
    await post({ op: "route", taskKeys: [taskKey], [side]: modelId || null }, "route");
  }

  if (!cfg) {
    return <p className="text-sm text-[var(--color-ink-soft)]">{msg?.text ?? "读取中…"}</p>;
  }

  const availableModels = cfg.models.filter((m) => m.enabled && m.caps.text !== false &&
    cfg.providers.some((p) => p.id === m.providerId && p.enabled));
  const modelLabel = (m: ModelRow): string =>
    `${cfg.providers.find((p) => p.id === m.providerId)?.name ?? "未知供应商"} / ${m.label ?? m.modelId}`;

  return (
    <div className="space-y-8">
      {msg && (
        <p
          className={`border-l-2 pl-3 text-sm ${
            msg.kind === "ok"
              ? "border-[var(--color-gold)] text-[var(--color-ink)]"
              : "border-[var(--color-cinnabar)] text-[var(--color-cinnabar)]"
          }`}
        >
          {msg.text}
        </p>
      )}

      {!cfg.appSecretSet && (
        <p className="border-l-2 border-[var(--color-cinnabar)] pl-3 text-sm text-[var(--color-cinnabar)]">
          未设 APP_SECRET：无法加密保存 API key。线上必须设置（换掉它会让已存的 key 全部解不开、登录态失效）。
        </p>
      )}

      <section>
        <h2 className="text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">一、添加服务商</h2>
        <p className="mt-1 text-xs text-[var(--color-ink-soft)]">
          先选供应商（品牌），再填 key。现只支持 openai-compatible 协议
          （/v1/chat/completions 形状）；Google（Gemini）走它的官方兼容入口。
        </p>

        {/* R02：供应商下拉。选中即回填地址，并清掉上一家的 key 与探测结果 */}
        <label className="mt-3 block">
          <span className="text-xs text-[var(--color-ink-soft)]">供应商</span>
          <select
            aria-label="供应商"
            value={presetKey}
            onChange={(e) => applyPreset(e.target.value)}
            className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1 text-sm outline-none focus:border-[var(--color-gold)]"
          >
            <option value="">（选择供应商）</option>
            {PRESETS.map((p) => (
              <option key={p.key} value={p.key}>
                {p.label}
              </option>
            ))}
          </select>
        </label>
        {presetByKey(presetKey)?.note && (
          <p className="mt-1 text-xs text-[var(--color-ink-soft)]">{presetByKey(presetKey)!.note}</p>
        )}

        <div className="mt-3 grid gap-2 sm:grid-cols-3">
          <label className="block">
            <span className="text-xs text-[var(--color-ink-soft)]">名字</span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="deepseek"
              className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1 text-sm outline-none focus:border-[var(--color-gold)]"
            />
          </label>
          <label className="block">
            <span className="text-xs text-[var(--color-ink-soft)]">base_url（可改）</span>
            <input
              value={baseUrl}
              onChange={(e) => { probeRevision.current += 1; setBaseUrl(e.target.value); setProbed(null); setPickedModel(""); }}
              placeholder="https://api.deepseek.com"
              className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1 text-sm outline-none focus:border-[var(--color-gold)]"
            />
          </label>
          <label className="block">
            <span className="text-xs text-[var(--color-ink-soft)]">API key</span>
            <input
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              type="password"
              autoComplete="off"
              placeholder="sk-…"
              className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1 text-sm outline-none focus:border-[var(--color-gold)]"
            />
          </label>
        </div>
        {baseUrl && (
          <p className="mt-1 break-all text-xs text-[var(--color-ink-soft)]">
            实际请求：{baseUrl.replace(/\/+$/, "")}
            {/\/(?:v\d+(?:beta|alpha)?|openai)$/i.test(baseUrl.replace(/\/+$/, "")) ? "" : "/v1"}
            /chat/completions
          </p>
        )}
        <div className="mt-2 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={probe}
            disabled={busy !== null || !baseUrl || !apiKey}
            className="border border-[var(--color-ink-soft)]/40 px-3 py-1.5 text-sm hover:border-[var(--color-gold)] hover:text-[var(--color-gold)] disabled:opacity-40"
          >
            {busy === "probe" ? "探测中…" : "二、测连通并列模型"}
          </button>
          <button
            type="button"
            onClick={saveProvider}
            disabled={busy !== null || !name || !baseUrl}
            className="border border-[var(--color-cinnabar)]/60 bg-[var(--color-cinnabar)]/90 px-3 py-1.5 text-sm text-[var(--color-paper)] disabled:opacity-40"
          >
            {busy === "provider" ? "保存中…" : "保存服务商"}
          </button>
        </div>

        {probed && probedFor === null && (
          <div className="mt-3 border border-[var(--color-gold)]/30 p-3">
            {/* R03：探测结果默认收起（可能上百条），收起不丢已选模型 */}
            <button
              type="button"
              aria-expanded={showProbed}
              onClick={() => setShowProbed((v) => !v)}
              className="flex w-full items-baseline justify-between gap-2 text-left text-xs text-[var(--color-ink-soft)] hover:text-[var(--color-gold)]"
            >
              <span>该商报告的模型（先保存服务商，再登记模型）</span>
              <span>
                {listSummary(probed.length, pickedModel)} {showProbed ? "▾ 收起" : "▸ 展开"}
              </span>
            </button>
            {showProbed && (
              <div className="mt-2 flex flex-wrap gap-1">
                {probed.map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setPickedModel(m)}
                    className={`border px-2 py-0.5 text-xs ${
                      pickedModel === m
                        ? "border-[var(--color-gold)] text-[var(--color-gold)]"
                        : "border-[var(--color-ink-soft)]/30"
                    }`}
                  >
                    {m}
                  </button>
                ))}
              </div>
            )}
            {!showProbed && pickedModel && (
              <p className="mt-1 text-xs text-[var(--color-gold)]">已选：{pickedModel}</p>
            )}
          </div>
        )}
      </section>

      <section>
        <h2 className="text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">已配服务商</h2>
        {cfg.providers.length === 0 ? (
          <p className="mt-2 text-sm text-[var(--color-ink-soft)]">还没有。</p>
        ) : (
          <ul className="mt-3 space-y-3">
            {cfg.providers.map((p) => (
              <li key={p.id} className="border border-[var(--color-gold)]/30 p-3">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-sm font-medium">{p.name}</span>
                  <span className="min-w-0 break-all text-xs text-[var(--color-ink-soft)]">
                    {p.baseUrl} · key {p.hasKey ? (p.keyMasked ?? "（解不开）") : "未填"}
                  </span>
                </div>
                {p.keyBroken && (
                  <p className="mt-2 border-l-2 border-[var(--color-cinnabar)] pl-2 text-xs text-[var(--color-cinnabar)]">
                    这个 key 解不开（多半是 APP_SECRET 换过了）。请重填一次 API key。
                  </p>
                )}

                <div className="mt-2 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => void probeProvider(p)}
                    disabled={busy !== null || !p.hasKey}
                    className="border border-[var(--color-ink-soft)]/40 px-2.5 py-1 text-xs hover:border-[var(--color-gold)] disabled:opacity-40"
                  >
                    二、测连通并列模型
                  </button>
                </div>

                {probed && probedFor === p.id && (
                  <div className="mt-3">
                    {/* R03：同样默认收起，收起后「登记/测回话」仍可用（选中的模型还在） */}
                    <button
                      type="button"
                      aria-expanded={showProbed}
              onClick={() => setShowProbed((v) => !v)}
                      className="flex w-full items-baseline justify-between gap-2 text-left text-xs text-[var(--color-ink-soft)] hover:text-[var(--color-gold)]"
                    >
                      <span>该商报告的模型（选一个）</span>
                      <span>
                        {listSummary(probed.length, pickedModel)} {showProbed ? "▾ 收起" : "▸ 展开"}
                      </span>
                    </button>
                    {showProbed && (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {probed.map((m) => (
                          <button
                            key={m}
                            type="button"
                            onClick={() => setPickedModel(m)}
                            className={`border px-2 py-0.5 text-xs ${
                              pickedModel === m
                                ? "border-[var(--color-gold)] text-[var(--color-gold)]"
                                : "border-[var(--color-ink-soft)]/30"
                            }`}
                          >
                            {m}
                          </button>
                        ))}
                      </div>
                    )}
                    {!showProbed && pickedModel && (
                      <p className="mt-1 text-xs text-[var(--color-gold)]">已选：{pickedModel}</p>
                    )}
                    <div className="mt-2 flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => void addModel(p.id, pickedModel)}
                        disabled={!pickedModel || busy !== null}
                        className="border border-[var(--color-ink-soft)]/40 px-2.5 py-1 text-xs disabled:opacity-40"
                      >
                        三、登记此模型
                      </button>
                      <button
                        type="button"
                        onClick={() => void probeModel(p.id, pickedModel)}
                        disabled={!pickedModel || busy !== null}
                        className="border border-[var(--color-ink-soft)]/40 px-2.5 py-1 text-xs disabled:opacity-40"
                      >
                        四、测它能回话
                      </button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h2 className="text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">任务路由</h2>
        <p className="mt-1 text-xs text-[var(--color-ink-soft)]">
          解析、旬报、开放旨意、角色对话、角色回奏和会议纪要分别选模；对话、回奏与会议纪要走各自的主/备用模型。
        </p>
        <table className="mt-3 w-full table-fixed text-sm">
          <tbody className="divide-y divide-[var(--color-gold)]/20">
            {cfg.taskKeys.map((k) => {
              const route = cfg.routes.find((r) => r.taskKey === k);
              return (
                <tr key={k}>
                  <td className="w-1/3 break-words py-2 pr-3 text-[var(--color-ink-soft)]">{TASK_LABEL[k] ?? k}</td>
                  <td className="py-2">
                    <div className="flex flex-wrap gap-2">
                      {(["primaryModelId", "fallbackModelId"] as const).map((side) => (
                        <label key={side} className="w-full min-w-0 sm:w-auto">
                          <span className="mr-2 text-xs">{side === "primaryModelId" ? "主模型" : "备用模型"}</span>
                          <select
                            aria-label={`${TASK_LABEL[k] ?? k} ${side === "primaryModelId" ? "主模型" : "备用模型"}`}
                            value={route?.[side] ?? ""}
                            onChange={(e) => void setRoute(k, e.target.value, side)}
                            disabled={busy !== null}
                            className="max-w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1 text-sm"
                          >
                            <option value="">{side === "primaryModelId" ? "（未配主模型）" : "（无备用模型）"}</option>
                            {route?.[side] && !availableModels.some((m) => m.id === route[side]) && (
                              <option value={route[side]!} disabled>（当前模型不可用，请重选）</option>
                            )}
                            {availableModels.map((m) => (
                              <option key={m.id} value={m.id}>{modelLabel(m)}</option>
                            ))}
                          </select>
                        </label>
                      ))}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>

        {/* R03：已登记模型列表可收起（默认展开）。收起只隐藏按钮，不动 task_route */}
        {cfg.models.length > 0 && (
          <div className="mt-3">
            <button
              type="button"
              aria-expanded={showRegistered}
              onClick={() => setShowRegistered((v) => !v)}
              className="flex w-full items-baseline justify-between gap-2 text-left text-xs text-[var(--color-ink-soft)] hover:text-[var(--color-gold)]"
            >
              <span>已登记模型（可一键把任务指向它）</span>
              <span>
                共 {cfg.models.length} 个 {showRegistered ? "▾ 收起" : "▸ 展开"}
              </span>
            </button>
            {showRegistered && (
              <div className="mt-2 flex flex-wrap gap-2">
                {cfg.models.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => void routeAll(m.id)}
                    disabled={busy !== null || !availableModels.some((available) => available.id === m.id)}
                    className="border border-[var(--color-ink-soft)]/40 px-2.5 py-1 text-xs hover:border-[var(--color-gold)] disabled:opacity-40"
                  >
                    一键把文本类任务全指向 {modelLabel(m)}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
