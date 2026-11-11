"use client";

import { useCallback, useEffect, useRef, useState } from "react";

interface Company {
  id: string;
  name: string;
  sector: string;
  prov: string;
  size: string;
  val: number;
  status: string;
  boss: string;
  blurb: string;
}

interface Stake {
  co: string;
  pct: number;
  cost: number;
  div_acc: number;
}

interface Roster {
  enabled: boolean;
  upgradeRequired: boolean;
  message?: string;
  list: Company[];
  stakes: Stake[];
}

interface Reply<T> {
  ok: boolean;
  data?: T;
  error?: string;
  message?: string;
  upgradeRequired?: boolean;
}

const buttonStyle = "border border-[var(--color-gold)]/60 px-3 py-2 text-sm hover:bg-[var(--color-gold)]/10 disabled:opacity-40";

export function CosRoster({ saveId, active = true }: { saveId: string; active?: boolean }) {
  const [roster, setRoster] = useState<Roster | null>(null);
  const [loading, setLoading] = useState(true);
  const [opening, setOpening] = useState(false);
  const [message, setMessage] = useState("");
  const [retryKey, setRetryKey] = useState<string | null>(null);
  const busy = useRef(false);
  const endpoint = `/api/saves/${saveId}/org/zonghui/cos`;

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const response = await fetch(endpoint, { cache: "no-store", signal });
      const body = await response.json() as Reply<Roster>;
      if (!response.ok || !body.ok || !body.data) {
        throw new Error(body.message ?? body.error ?? "商号名册读取失败");
      }
      if (!signal?.aborted) setRoster(body.data);
    } catch (error) {
      if (!signal?.aborted) setMessage(error instanceof Error ? error.message : "商号名册读取失败");
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [endpoint]);

  useEffect(() => {
    if (!active || busy.current) return;
    const controller = new AbortController();
    setMessage("");
    void load(controller.signal);
    return () => controller.abort();
  }, [active, load]);

  async function open() {
    if (busy.current || loading || !roster || roster.enabled || roster.upgradeRequired) return;
    busy.current = true;
    setOpening(true);
    setMessage("");
    // 新动作生成新键；网络失败或未完成的请求重试沿用原键。
    const key = retryKey ?? crypto.randomUUID();
    setRetryKey(key);
    try {
      const response = await fetch(endpoint, { method: "POST", headers: { "Idempotency-Key": key } });
      const body = await response.json() as Reply<{ message?: string; upgradeRequired?: boolean }>;
      if (!response.ok || !body.ok) {
        const reason = body.message ?? body.error ?? body.data?.message ?? "开启商号失败";
        setMessage(reason);
        if (body.upgradeRequired || body.data?.upgradeRequired || reason === "需要规则版本升级") {
          setRoster((current) => current && { ...current, upgradeRequired: true, message: reason });
        }
        // 明确拒办后下次点击是新动作；服务端尚在办理时仍按原键重试。
        if (response.status < 500 && response.status !== 409) setRetryKey(null);
        return;
      }
      setRetryKey(null);
      setRoster(null);
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "开启商号失败");
    } finally {
      busy.current = false;
      setOpening(false);
    }
  }

  const upgradeReason = roster?.upgradeRequired ? roster.message ?? "需要规则版本升级" : "";

  return (
    <section aria-label="总会商号" aria-busy={loading || opening}
      className="mt-4 min-w-0 border border-[var(--color-gold)]/40 p-4 text-sm">
      <h2 className="text-base font-medium tracking-widest">总会 · 商号</h2>
      <p className="mt-2 text-xs text-[var(--color-ink-soft)]">名册只读。投资与撤资请走口谕，在现有预览卡核对。</p>
      <div role="status" className="mt-3 break-words">
        {loading && <p>正在读取商号名册…</p>}
        {message && <p className="whitespace-pre-wrap text-[var(--color-cinnabar)]">{message}</p>}
        {upgradeReason && upgradeReason !== message && <p className="text-[var(--color-cinnabar)]">{upgradeReason}</p>}
      </div>
      {!loading && !roster && <button type="button" onClick={() => { setMessage(""); void load(); }} className={buttonStyle}>重新读取名册</button>}
      {roster && !roster.enabled && (
        <div className="mt-3">
          <p>商号名册未开启</p>
          <button type="button" disabled={loading || opening || roster.upgradeRequired}
            onClick={() => void open()} className={`mt-2 ${buttonStyle}`}>
            {opening ? "正在开启…" : retryKey ? "重试开启商号" : "开启商号"}
          </button>
        </div>
      )}
      {roster?.enabled && (
        <>
          <h3 className="mt-4 font-medium">商号名册</h3>
          {roster.list.length === 0 && <p className="mt-2 text-[var(--color-ink-soft)]">暂无商号</p>}
          <ul className="mt-2 grid min-w-0 gap-3 md:grid-cols-2">
            {roster.list.map((company) => (
              <li key={company.id} className="min-w-0 break-words border border-[var(--color-gold)]/25 p-3">
                <h4 className="font-medium">{company.name}</h4>
                <dl className="mt-2 grid grid-cols-2 gap-2">
                  <Field label="行业">{company.sector}</Field>
                  <Field label="省">{company.prov}</Field>
                  <Field label="规模">{company.size}</Field>
                  <Field label="估值">{company.val} 万两</Field>
                  <Field label="经营状态">{company.status}</Field>
                  <Field label="掌柜">{company.boss}</Field>
                </dl>
                <p className="mt-2 whitespace-pre-wrap text-[var(--color-ink-soft)]">简介：{company.blurb}</p>
              </li>
            ))}
          </ul>
          <h3 className="mt-5 font-medium">总会持股</h3>
          {roster.stakes.length === 0 && <p className="mt-2 text-[var(--color-ink-soft)]">总会暂无持股</p>}
          <ul className="mt-2 grid min-w-0 gap-3 md:grid-cols-2">
            {roster.stakes.map((stake) => (
              <li key={stake.co} className="min-w-0 break-words border border-[var(--color-gold)]/25 p-3">
                <dl className="grid grid-cols-2 gap-2">
                  <Field label="商号">{roster.list.find((company) => company.id === stake.co)?.name ?? stake.co}</Field>
                  <Field label="持股">{stake.pct}%</Field>
                  <Field label="成本">{stake.cost} 万两</Field>
                  <Field label="累计分红">{stake.div_acc} 万两</Field>
                </dl>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="min-w-0"><dt className="text-xs text-[var(--color-ink-soft)]">{label}</dt><dd>{children}</dd></div>;
}
