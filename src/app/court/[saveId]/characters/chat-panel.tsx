"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import { chatDraftStorageKey, updateChatEntry } from "@/lib/chat/core";

/**
 * 角色单聊面板（P2-1）。
 *
 * 纪律：
 * - 会话按**稳定人物键**取：同一人物兼任多个部门仍是同一个会话；
 * - 每个会话的草稿写 sessionStorage，切换人物不丢；
 * - 消息与发送结果都写回**发起请求的那个会话键**，晚到的回复不会串到当前人物；
 * - 模型未配/回复失败时保留玩家消息，只对失败的那条角色回复提供重试；
 * - 满 6 轮后只能点「再次召见」，不自动续聊。
 */

interface ChatMessageView {
  id: string;
  role: "player" | "character";
  characterId: string | null;
  body: string;
  seq: number;
  summonNo: number;
  roundNo: number;
  status: "pending" | "done" | "failed";
  error: string | null;
}

interface ChatPayload {
  conversation: {
    id: string;
    saveId: string;
    kind: string;
    characterId: string;
    characterName: string;
    status: string;
    summonNo: number;
    version: number;
  };
  character: {
    key: string;
    characterId: string | null;
    name: string;
    turn: number;
    posts: { post: string; org: string; fen?: string | null; duty?: string | null; gone?: boolean }[];
  };
  messages: ChatMessageView[];
  rounds: {
    summonNo: number;
    used: number;
    limit: number;
    canSend: boolean;
    mustSummonAgain: boolean;
  };
  model: {
    configured: boolean;
    taskKey: string;
    settingsPath: string;
  };
  send?: { notice: string | null; status: "done" | "failed" };
  retry?: { notice: string | null; status: "done" | "failed" | "already-done" };
}

interface Envelope<T> {
  ok: boolean;
  code: number;
  data?: T;
  error?: string;
}

interface Entry {
  loading: boolean;
  data: ChatPayload | null;
  error: string | null;
  sending: boolean;
  retrying: string | null;
  summoning: boolean;
}

function blankEntry(): Entry {
  return { loading: true, data: null, error: null, sending: false, retrying: null, summoning: false };
}

export function ChatPanel({
  saveId,
  characterId,
  name,
  post,
  /** 外层容器附加类（并列布局里由父级控制高度，见 characters-view） */
  className = "",
  /** 消息区是否用内部滚动（并列同高时需要，否则长消息把整页撑长） */
  scrollBody = false,
}: {
  saveId: string;
  characterId?: string;
  name: string;
  post?: string;
  className?: string;
  scrollBody?: boolean;
}) {
  /** 稳定 ID 优先；旧档没有稳定 ID 时用姓名，与服务层的兼容键保持一致。 */
  const key = characterId || name;
  const encoded = encodeURIComponent(key);
  const [entries, setEntries] = useState<Record<string, Entry>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const loaded = useRef<Set<string>>(new Set());
  const entry = entries[key] ?? blankEntry();

  const update = useCallback((target: string, fn: (current: Entry) => Entry) => {
    setEntries((prev) => updateChatEntry(prev, target, (current) => fn(current ?? blankEntry())));
  }, []);

  const writeDraft = useCallback((target: string, value: string) => {
    setDrafts((prev) => ({ ...prev, [target]: value }));
    try {
      sessionStorage.setItem(chatDraftStorageKey(saveId, target), value);
    } catch {
      // 浏览器禁用 storage 时只保留内存草稿；不影响会话本身。
    }
  }, [saveId]);

  const load = useCallback(async (target: string) => {
    update(target, (current) => ({ ...current, loading: true, error: null }));
    try {
      const response = await fetch(
        `/api/saves/${saveId}/characters/${encodeURIComponent(target)}/conversation`,
      );
      const body = (await response.json()) as Envelope<ChatPayload>;
      if (!body.ok || !body.data) throw new Error(body.error ?? "读取会话失败");
      update(target, (current) => ({ ...current, loading: false, data: body.data!, error: null }));
    } catch (error) {
      loaded.current.delete(target);
      update(target, (current) => ({
        ...current,
        loading: false,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }, [saveId, update]);

  useEffect(() => {
    if (!loaded.current.has(key)) {
      loaded.current.add(key);
      void load(key);
    }
    setDrafts((prev) => {
      if (Object.prototype.hasOwnProperty.call(prev, key)) return prev;
      let saved = "";
      try {
        saved = sessionStorage.getItem(chatDraftStorageKey(saveId, key)) ?? "";
      } catch {
        // 无 storage 时草稿只在本次组件生命周期内保留。
      }
      return { ...prev, [key]: saved };
    });
  }, [key, saveId, load]);

  async function send(): Promise<void> {
    const text = (drafts[key] ?? "").trim();
    if (!text || entry.sending || entry.data?.rounds.mustSummonAgain) return;
    const idempotency = newKey();
    update(key, (current) => ({ ...current, sending: true, error: null }));
    try {
      const response = await fetch(
        `/api/saves/${saveId}/characters/${encoded}/conversation/messages`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": idempotency },
          body: JSON.stringify({ text }),
        },
      );
      const body = (await response.json()) as Envelope<ChatPayload>;
      if (body.data) {
        // 模型失败的 data 里也带着已落库的玩家消息与失败回复，必须照样写回。
        update(key, (current) => ({
          ...current,
          sending: false,
          data: body.data!,
          error: body.ok ? null : body.error ?? "角色回复生成失败",
        }));
        writeDraft(key, "");
      } else {
        update(key, (current) => ({
          ...current,
          sending: false,
          error: body.error ?? "发送失败，草稿已保留",
        }));
      }
    } catch (error) {
      // 网络失败时不清草稿：玩家可以改完再发，避免消息凭空消失。
      update(key, (current) => ({
        ...current,
        sending: false,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }

  async function retry(messageId: string): Promise<void> {
    update(key, (current) => ({ ...current, retrying: messageId, error: null }));
    try {
      const response = await fetch(
        `/api/saves/${saveId}/characters/${encoded}/conversation/messages/${encodeURIComponent(messageId)}/retry`,
        { method: "POST" },
      );
      const body = (await response.json()) as Envelope<ChatPayload>;
      if (body.data) {
        update(key, (current) => ({
          ...current,
          retrying: null,
          data: body.data!,
          error: body.ok ? null : body.error ?? "重试失败",
        }));
      } else {
        update(key, (current) => ({
          ...current,
          retrying: null,
          error: body.error ?? "重试失败",
        }));
      }
    } catch (error) {
      update(key, (current) => ({
        ...current,
        retrying: null,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }

  async function summonAgain(): Promise<void> {
    if (!entry.data || entry.summoning) return;
    update(key, (current) => ({ ...current, summoning: true, error: null }));
    try {
      const response = await fetch(
        `/api/saves/${saveId}/characters/${encoded}/conversation/summon`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ expectedSummonNo: entry.data.conversation.summonNo }),
        },
      );
      const body = (await response.json()) as Envelope<ChatPayload>;
      if (body.data) {
        update(key, (current) => ({
          ...current,
          summoning: false,
          data: body.data!,
          error: body.ok ? null : body.error ?? "再次召见失败",
        }));
      } else {
        update(key, (current) => ({
          ...current,
          summoning: false,
          error: body.error ?? "再次召见失败",
        }));
      }
    } catch (error) {
      update(key, (current) => ({
        ...current,
        summoning: false,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }

  const data = entry.data;
  const posts = data?.character.posts ?? [];
  const currentPost = posts.length > 0
    ? posts.map((p) => `${p.org} · ${p.post}`).join("／")
    : post ?? "暂无在任岗位";
  const draft = drafts[key] ?? "";
  const blockedByRounds = Boolean(data?.rounds.mustSummonAgain);

  return (
    <section aria-label={`与${name}单聊`}
      className={`${scrollBody ? "flex min-h-0 flex-col" : ""} border border-[var(--color-gold)]/40 ${className}`}>
      <header className="border-b border-[var(--color-gold)]/25 px-4 py-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-base font-medium tracking-widest">与 {data?.character.name ?? name} 对话</h3>
          {data?.rounds && (
            <span className="text-xs text-[var(--color-ink-soft)]">
              第 {data.rounds.summonNo} 次召见 · 已用 {data.rounds.used}/{data.rounds.limit} 轮
            </span>
          )}
        </div>
        <p className="mt-1 text-xs text-[var(--color-ink-soft)]">{currentPost}</p>
        <p className="mt-1 text-xs">
          {!data ? (
            <span className="text-[var(--color-ink-soft)]">模型配置：读取中…</span>
          ) : data.model.configured ? (
            <span className="text-[var(--color-ink-soft)]">模型：已配置「角色对话」（npc_chat）</span>
          ) : (
            <span className="text-[var(--color-cinnabar)]">
              模型：未配置「角色对话」
              <Link href="/settings/llm" className="ml-2 underline hover:text-[var(--color-gold)]">
                去 /settings/llm 设置
              </Link>
            </span>
          )}
        </p>
      </header>

      {/* 消息区：并列布局时占满剩余高度并内部滚动，长对话不会把整页撑长 */}
      <div className={scrollBody ? "min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3" : "px-4 py-3"}>
        {entry.loading && <p className="text-sm text-[var(--color-ink-soft)]">正在读取会话…</p>}
        {entry.error && (
          <p role="alert" className="mb-3 border-l-2 border-[var(--color-cinnabar)] pl-2 text-sm text-[var(--color-cinnabar)]">
            {entry.error}
            <button type="button" onClick={() => { loaded.current.delete(key); void load(key); }}
              className="ml-3 text-[var(--color-ink-soft)] underline">
              重新读取
            </button>
          </p>
        )}
        {!entry.loading && data && data.messages.length === 0 && (
          <p className="text-sm text-[var(--color-ink-soft)]">尚无对话。写一句，开始这次召见。</p>
        )}

        {data && data.messages.length > 0 && (
          <ul className="space-y-3">
            {data.messages.map((message) => (
              <li key={message.id} className={message.role === "player" ? "text-right" : "text-left"}>
                <p className="text-xs text-[var(--color-ink-soft)]">
                  {message.role === "player" ? "皇上" : data.character.name}
                  <span className="ml-2">第 {message.roundNo} 轮</span>
                </p>
                {message.status === "pending" ? (
                  <p className="text-sm text-[var(--color-ink-soft)]">（{message.role === "player" ? "已送出" : "正在回复"}…）</p>
                ) : message.status === "failed" ? (
                  <div className="text-sm">
                    <p className="border-l-2 border-[var(--color-cinnabar)] pl-2 text-[var(--color-cinnabar)]">
                      {message.role === "player" ? "这一轮未得到回复。" : `回复失败：${message.error ?? "模型不可用"}`}
                    </p>
                    {message.role === "character" && (
                      <button type="button" onClick={() => void retry(message.id)}
                        disabled={entry.retrying === message.id}
                        className="mt-1 border border-[var(--color-gold)]/50 px-2 py-0.5 text-xs disabled:opacity-40">
                        {entry.retrying === message.id ? "重试中…" : "重试这条回复"}
                      </button>
                    )}
                  </div>
                ) : (
                  <p className="mt-1 whitespace-pre-wrap border-l-2 border-[var(--color-gold)]/35 pl-2 text-sm leading-6">
                    {message.body}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}

        {data && (
          <div className="mt-4 border-t border-[var(--color-gold)]/20 pt-3">
            {blockedByRounds ? (
              <div className="text-sm">
                <p className="text-[var(--color-cinnabar)]">
                  本次召见已满 {data.rounds.limit} 轮。同一会话内需显式「再次召见」才能继续。
                </p>
                <button type="button" onClick={() => void summonAgain()} disabled={entry.summoning}
                  className="mt-2 border border-[var(--color-gold)] px-3 py-1.5 disabled:opacity-40">
                  {entry.summoning ? "正在另起一段…" : "再次召见"}
                </button>
              </div>
            ) : (
              <>
                <label className="block text-xs text-[var(--color-ink-soft)]" htmlFor={`chat-input-${key}`}>
                  对{data.character.name}说话（草稿按人物分别保留）
                </label>
                <textarea id={`chat-input-${key}`} rows={3} value={draft}
                  onChange={(event) => writeDraft(key, event.target.value)}
                  disabled={entry.sending}
                  className="mt-1 w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1.5 text-sm outline-none focus:border-[var(--color-gold)] disabled:opacity-60" />
                <div className="mt-2 flex flex-wrap items-center gap-3">
                  <button type="button" onClick={() => void send()}
                    disabled={!draft.trim() || entry.sending || entry.loading}
                    className="border border-[var(--color-gold)] px-3 py-1.5 text-sm disabled:opacity-40">
                    {entry.sending ? "等待回复…" : "发送"}
                  </button>
                  <span className="text-xs text-[var(--color-ink-soft)]">
                    聊天不推进一旬，也不改世界数值。
                  </span>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

/** 16 字节随机键，与组织面板保持同一做法。 */
function newKey(): string {
  const bytes = new Uint8Array(8);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
