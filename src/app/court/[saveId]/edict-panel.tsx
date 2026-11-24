"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { requestUndo } from "./undo-action";

/**
 * 下旨面板（SPEC §4.3）。
 *
 * 流程：原话 → 预览（`/edicts/preview`，不写档不推进）→ 可编辑结构化字段 →
 * 提交（带 `Idempotency-Key`）→ 显示结算与旬报。
 *
 * 两条关键行为：
 * - **编辑后以结构化动作提交，不再调模型**：只要动过字段，提交就走 `fields`，
 *   服务端不再解析原话。原旨仍随 `text` 送去记入 `note`。
 * - **无 key / 解析失败也要能下旨**：预览返回 `source: "manual"` 时直接显示手填表单，
 *   不把玩家堵在门口（工单 §1.4 第三条）。
 */

interface PreviewResult {
  source: "local" | "model" | "cache" | "manual";
  route: string;
  argv: string[] | null;
  fields: Record<string, string> | null;
  estimate?: { dc: number | null; note: string };
  rejectReason?: string;
  degraded?: string;
  open?: {
    plan: { title: string; actor: string; ops: Record<string, unknown>[] };
    estimate: {
      cost: number;
      benefit: number;
      factor: number;
      verdict: string;
      dc: number;
      dc_parts: Record<string, number>;
      pays: [string, number][];
      hurt: string[];
      repeat: number;
    };
    retries: number;
    cached: boolean;
  };
  ms: number;
}

interface SubmitResult {
  code: number;
  report: string;
  reportSrc: string;
  logLine: string | null;
  reportRejected?: string;
  message?: string;
}

const SOURCE_LABEL: Record<string, string> = {
  local: "本地规则",
  model: "模型",
  cache: "缓存",
  manual: "手填",
  open_cache: "开放旨意缓存",
};

/** 路由的可读名。`decide` 只是提示「该去奏章箱」，不是可执行的下旨路由。 */
const ROUTE_LABEL: Record<string, string> = {
  act: "五类旨意",
  roster: "人事",
  zh: "总会",
  status: "问国势",
  undo: "收回成命",
  policy: "政令",
  open: "开放旨意",
  decide: "准驳（奏章箱）",
  reject: "不受理",
};

const FIELD_LABEL: Record<string, string> = {
  type: "类别",
  target: "对象",
  amount: "银（万两）",
  grain: "粮（万石）",
  troops: "兵（万）",
  actor: "主办",
  src: "出处",
  level: "档位",
  mode: "任/免",
  post: "职",
  faction: "派系",
  need: "所需",
  on_done: "告成效果",
  from: "兵源",
  note: "原旨",
  op: "动作",
  _old: "原任者",
  new: "接任者",
  by: "出处",
  set: "登记政令",
  clear: "取消政令",
  turns: "持续旬数",
  title: "题名",
  ops: "原语条数",
};

const FIELD_ORDER = [
  "type",
  "target",
  "amount",
  "grain",
  "troops",
  "actor",
  "src",
  "level",
  "mode",
  "post",
  "faction",
  "need",
  "on_done",
  "from",
  // 人事（roster replace 旧 新 --by …）的位置参数
  "op",
  "_old",
  "new",
  "by",
  // 政令
  "set",
  "clear",
  "turns",
  // 开放旨意（ops 明细存在 _plan，不摊开）
  "title",
  "ops",
];

/** 国势摘要的排版：只列要目，别把整份 world.json 倒出来。 */
function formatState(s: Record<string, unknown>): string {
  const n = (v: unknown): string => (typeof v === "number" ? (Number.isInteger(v) ? String(v) : v.toFixed(1)) : "—");
  const prov = (s["prov"] ?? {}) as Record<string, { min?: number }>;
  const provLine = Object.entries(prov)
    .map(([k, v]) => `${k}${n(v?.min)}`)
    .join("，");
  return [
    `${s["date"] ?? ""} · 第 ${n(s["turn"])} 回合`,
    `太仓 ${n(s["tc"])} 万两 · 内帑 ${n(s["nt"])} 万两 · 太仓粮 ${n(s["grain"])} 万石`,
    `民心 ${n(s["minxin"])} · 北虏 ${n(s["beilu"])} · 倭寇 ${n(s["wokou"])} · 党争 ${n(s["dang"])}`,
    provLine ? `诸省民心：${provLine}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function EdictPanel({ saveId, onDone, canForce = false }: { saveId: string; onDone?: () => void; canForce?: boolean }) {  const router = useRouter();
  const [text, setText] = useState("");
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [fields, setFields] = useState<Record<string, string> | null>(null);
  const [edited, setEdited] = useState(false);
  const [busy, setBusy] = useState<"preview" | "submit" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SubmitResult | null>(null);
  /** 国势查询的结果（走 /state，不是下旨） */
  const [state, setState] = useState<Record<string, unknown> | null>(null);
  /** SSE 推来的旬报（流式显示） */
  const [streamed, setStreamed] = useState<{ text: string; seq: number } | null>(null);
  const [streaming, setStreaming] = useState(false);
  const streamStopRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      streamStopRef.current?.();
      streamStopRef.current = null;
    };
  }, []);

  /**
   * 下旨 + 订阅 SSE（SPEC §4.3「旬报流式输出」）。
   *
   * 顺序：**先建 SSE 连接，再发 POST**。服务端的 `hello` 会回报「从哪个 seq 之后开始推」，
   * 所以只要连接在 POST 之前建立，结算后写入的那条旬报就不会漏。
   *
   * 结算本身仍走 POST 的返回值，**不依赖这条流**——旬报失败不回滚结算（§5.10 末条）。
   * 关流：收到 `done`、`onerror`、POST 返回最终结果、组件卸载或 45 秒兜底，任一都会 `close()`。
   */
  async function submitAndStream(payload: Record<string, unknown>): Promise<void> {
    streamStopRef.current?.();
    setStreamed(null);
    setStreaming(true);

    const es = new EventSource(`/api/saves/${saveId}/stream`);
    let closed = false;
    let guard: ReturnType<typeof setTimeout> | undefined;

    const stop = (): void => {
      if (closed) return;
      closed = true;
      if (guard) clearTimeout(guard);
      es.close();
      if (streamStopRef.current === stop) {
        streamStopRef.current = null;
      }
      setStreaming(false);
    };
    streamStopRef.current = stop;

    es.addEventListener("report", (ev) => {
      try {
        const d = JSON.parse((ev as MessageEvent).data) as { text: string; seq: number };
        if (d.text) setStreamed({ text: d.text, seq: d.seq });
      } catch {
        /* 坏事件忽略，别让一条脏数据打断整个流 */
      }
    });
    es.addEventListener("done", stop);
    es.onerror = stop;
    guard = setTimeout(stop, 45_000);

    try {
      const res = await fetch(`/api/saves/${saveId}/edicts`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": `${saveId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        },
        body: JSON.stringify(payload),
      });
      const body = (await res.json()) as { ok: boolean; code: number; data?: SubmitResult; error?: string };
      if (!body.data) throw new Error(body.error ?? "下旨失败");
      setResult({ ...body.data, code: body.code, message: body.error ?? body.data.message });
      setPreview(null);
      setText("");
      // POST /edicts 在阶段三模型润色完成后才返回，已拿到权威终态旬报，立即收口 SSE 连接
      stop();
      // 下旨后刷新服务端组件：国势、在办进度、旬报都是服务端读的
      router.refresh();
      onDone?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      stop();
    }
  }

  async function doPreview(): Promise<void> {
    setBusy("preview");
    setError(null);
    setResult(null);
    setState(null);
    try {
      const res = await fetch(`/api/saves/${saveId}/edicts/preview`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      const body = (await res.json()) as { ok: boolean; data?: PreviewResult; error?: string };
      if (!body.ok || !body.data) throw new Error(body.error ?? "预览失败");
      setPreview(body.data);
      setFields(body.data.fields);
      setEdited(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  /** 国势：直接问 /state，不推进、不写下旨（原先会被当成空 argv 报「缺少可执行的命令」）。 */
  async function doStatus(): Promise<void> {
    setBusy("submit");
    setError(null);
    setResult(null);
    try {
      const res = await fetch(`/api/saves/${saveId}/state`);
      const body = (await res.json()) as { ok: boolean; data?: Record<string, unknown>; error?: string };
      if (!body.ok || !body.data) throw new Error(body.error ?? "读国势失败");
      setState(body.data);
      setPreview(null);
      setText("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  /** 收回成命：与首页按钮共用 `requestUndo`，走同一个 /undo 接口（空旬拒办在引擎里）。 */
  async function doUndo(force = false): Promise<void> {
    setBusy("submit");
    setError(null);
    setResult(null);
    try {
      const result = await requestUndo(saveId, force);
      if (!result.ok) {
        // code 3 = 天时已过（自动推进开、最近一步是空旬）——照实显示，不吞
        setError(result.error ?? "撤销失败");
        return;
      }
      setPreview(null);
      setText("");
      setResult({ code: 0, report: "已收回成命。", reportSrc: "none", logLine: null });
      router.refresh();
      onDone?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function doSubmit(): Promise<void> {
    setBusy("submit");
    setError(null);
    try {
      // 预览已经分流到 status/undo 的，不该再走这里
      if (preview?.route === "status") return await doStatus();
      if (preview?.route === "undo") return await doUndo();

      // 改过字段就用结构化字段提交（不再调模型）；没改过就用预览给的 argv。
      // route 必须一起送：人事是位置参数，不能按 act 的旗标重建。
      const route = preview?.route ?? "act";
      const payload: Record<string, unknown> = { text, route };
      if (fields && edited) payload.fields = fields;
      else if (preview?.argv) payload.argv = preview.argv;
      else if (fields) payload.fields = fields;
      else throw new Error("没有可执行的命令：请先预览，或手填结构化字段");

      // 空 argv 的命令（status/undo）不该落到下旨接口
      if (Array.isArray(payload.argv) && (payload.argv as string[]).length === 0) {
        if (route === "status") return await doStatus();
        if (route === "undo") return await doUndo();
      }

      await submitAndStream(payload);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  function setField(key: string, value: string): void {
    setFields((prev) => ({ ...(prev ?? {}), [key]: value }));
    setEdited(true);
  }

  // 模型解析失败退回手填时，玩家必须先改动任一字段才能确认下旨；避免把默认字段原样提交。
  const manualNeedsEdit = preview?.source === "manual" && !edited;
  const canSubmit = Boolean(preview?.argv || fields) && !manualNeedsEdit;
  return (
    <section className="border border-[var(--color-gold)]/40 bg-[var(--color-paper-deep)]/30 p-4">
      <h2 className="text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">下旨</h2>

      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={2}
        placeholder="拨银三十万两修宣府烽堠，着秦惊鸿主办"
        className="mt-3 w-full resize-y border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-3 py-2 text-base outline-none focus:border-[var(--color-gold)]"
      />

      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={doPreview}
          disabled={busy !== null || text.trim().length === 0}
          className="border border-[var(--color-ink-soft)]/40 px-3 py-1.5 text-sm transition-colors hover:border-[var(--color-gold)] hover:text-[var(--color-gold)] disabled:opacity-40"
        >
          {busy === "preview" ? "解析中…" : "预览解析"}
        </button>
        <button
          type="button"
          onClick={doSubmit}
          disabled={busy !== null || !canSubmit}
          className="border border-[var(--color-cinnabar)]/60 bg-[var(--color-cinnabar)]/90 px-4 py-1.5 text-sm text-[var(--color-paper)] transition-opacity hover:opacity-90 disabled:opacity-40"
        >
          {busy === "submit" ? "结算中…" : "确认下旨（推进一旬）"}
        </button>
        <span className="text-xs text-[var(--color-ink-soft)]">预览不写档、不推进</span>
        {manualNeedsEdit && (
          <span className="text-xs text-[var(--color-gold)]">手填字段尚未改动：改任一项后「确认下旨」才可用</span>
        )}
      </div>

      {error && (
        <p className="mt-3 border-l-2 border-[var(--color-cinnabar)] pl-3 text-sm text-[var(--color-cinnabar)]">
          {error}
        </p>
      )}

      {preview?.degraded && (
        <p className="mt-3 text-sm text-[var(--color-ink-soft)]">提示：{preview.degraded}</p>
      )}

      {preview?.rejectReason && (
        <p className="mt-3 border-l-2 border-[var(--color-gold)] pl-3 text-sm">
          此旨未能施行：{preview.rejectReason}
          <span className="ml-2 text-xs text-[var(--color-ink-soft)]">（可改原话重试，或手填）</span>
        </p>
      )}

      {preview && (
        <div className="mt-4 border-t border-[var(--color-gold)]/25 pt-3">
          <div className="flex flex-wrap items-baseline gap-3 text-xs text-[var(--color-ink-soft)]">
            <span>解析来源：{SOURCE_LABEL[preview.source] ?? preview.source}</span>
            <span>路由：{ROUTE_LABEL[preview.route] ?? preview.route}</span>
            <span>{preview.ms}ms</span>
            {edited && <span className="text-[var(--color-gold)]">已编辑：提交时不再调模型</span>}
          </div>

          {fields && (
            <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
              {FIELD_ORDER.filter((k) => k in fields).map((key) => (
                <label key={key} className="block">
                  <span className="text-xs text-[var(--color-ink-soft)]">{FIELD_LABEL[key] ?? key}</span>
                  <input
                    value={fields[key] ?? ""}
                    onChange={(e) => setField(key, e.target.value)}
                    className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1 text-sm outline-none focus:border-[var(--color-gold)]"
                  />
                </label>
              ))}
            </div>
          )}

          {preview.estimate?.note && (
            <p className="mt-2 text-xs text-[var(--color-ink-soft)]">{preview.estimate.note}</p>
          )}

          {preview.open && (
            <div className="mt-3 border border-[var(--color-gold)]/30 p-3 text-sm">
              <p className="text-xs text-[var(--color-ink-soft)]">
                开放旨意：{preview.open.plan.title}（{preview.open.plan.actor}主办）·
                {preview.open.plan.ops.length} 条原语
                {preview.open.cached && " · 缓存命中"}
                {preview.open.retries > 0 && ` · 重拆 ${preview.open.retries} 次`}
              </p>
              <ul className="mt-2 space-y-0.5 text-xs text-[var(--color-ink-soft)]">
                {preview.open.plan.ops.map((op, i) => (
                  <li key={i}>
                    {String(op["op"] ?? "?")}
                    {op["name"] ? ` · ${op["name"]}` : ""}
                    {op["key"] ? ` · ${op["key"]}` : ""}
                    {op["dir"] ? ` ${op["dir"]}` : ""}
                    {op["tier"] ? `（${op["tier"]}）` : ""}
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-xs">
                预估 DC{preview.open.estimate.dc} · 代价 {preview.open.estimate.cost} · 收益{" "}
                {preview.open.estimate.benefit}
                {preview.open.estimate.factor !== 1 && ` · 折 ${preview.open.estimate.factor}`}
                {preview.open.estimate.verdict === "折" && "（收益过大，按守恒折减）"}
              </p>
              {preview.open.estimate.hurt.length > 0 && (
                <p className="mt-1 text-xs text-[var(--color-cinnabar)]">
                  伤派系：{preview.open.estimate.hurt.join("、")}
                </p>
              )}
            </div>
          )}

          {preview.route === "decide" && (
            <p className="mt-3 text-sm text-[var(--color-ink-soft)]">
              准驳上奏与廷议走奏章箱（W4 接入）。此处只认得出、不擅自结算——免得一句话把账改了。
            </p>
          )}

          {preview.route === "undo" && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void doUndo(false)}
                disabled={busy !== null}
                className="border border-[var(--color-ink-soft)]/40 px-3 py-1 text-sm hover:border-[var(--color-cinnabar)] disabled:opacity-40"
              >
                收回成命
              </button>
              {canForce && (
                <button
                  type="button"
                  onClick={() => void doUndo(true)}
                  disabled={busy !== null}
                  className="border border-[var(--color-ink-soft)]/30 px-3 py-1 text-xs text-[var(--color-ink-soft)] hover:border-[var(--color-cinnabar)] disabled:opacity-40"
                >
                  强制（连空旬一并撤回）
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {streaming && !streamed && !result && (
        <p className="mt-3 text-sm text-[var(--color-ink-soft)]">钦天监正在写旬报…</p>
      )}
      {!result && streamed && (
        <div className="mt-4 border-t border-[var(--color-gold)]/25 pt-3">
          <p className="text-xs text-[var(--color-ink-soft)]">旬报（流式推送）</p>
          <pre className="mt-2 whitespace-pre-wrap font-[inherit] text-sm leading-7">{streamed.text}</pre>
        </div>
      )}

      {state && (
        <div className="mt-4 border-t border-[var(--color-gold)]/25 pt-3">
          <p className="text-sm text-[var(--color-ink-soft)]">当前国势（未推进）</p>
          <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap font-[inherit] text-sm leading-6">
            {formatState(state)}
          </pre>
        </div>
      )}

      {result && (
        <div className="mt-4 border-t border-[var(--color-gold)]/25 pt-3">
          <p className="text-sm text-[var(--color-ink-soft)]">
            {result.message ?? ""}
            {result.reportSrc === "template" && "（旬报用模板兜底）"}
          </p>
          <pre className="mt-2 whitespace-pre-wrap font-[inherit] text-sm leading-7">{result.report}</pre>
          {result.reportRejected && (
            <p className="mt-2 text-xs text-[var(--color-cinnabar)]">
              模型旬报未通过数字校验：{result.reportRejected}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
