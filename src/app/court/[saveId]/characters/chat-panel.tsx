"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";

import { chatDraftStorageKey, updateChatEntry } from "@/lib/chat/core";
import {
  browserStorage,
  readShowInnerVoice,
  SHOW_INNER_VOICE_EVENT,
  SHOW_INNER_VOICE_STORAGE_KEY,
} from "@/lib/chat/display-prefs";
import { parseStageDirections } from "@/lib/chat/stage-directions";
import { composerFixedStyle } from "@/lib/ui/mobile-composer";
import { useMobileComposer } from "@/lib/ui/use-mobile-composer";

import { PortraitImage, usePortraitLibrary } from "./portrait-view";

/**
 * 角色单聊：悬浮私聊窗口（SPEC §4.9 第 1–7、9 条，2026-10-31 产品方确认）。
 *
 * 纪律（保留 P2-1 的全部现有行为）：
 * - 会话按**稳定人物键**取：同一人物兼任多个部门仍是同一个会话；
 * - 每个会话的草稿写 sessionStorage，切换人物/关闭窗口都不丢；
 * - 消息与发送结果都写回**发起请求的那个会话键**，晚到的回复不会串到当前人物；
 * - 模型未配/回复失败时保留玩家消息，只对失败的那条角色回复提供重试；
 * - 满 6 轮后只能点「再次召见」，不自动续聊。
 *
 * 本次新增的交互（条文 1–7、9）：
 * - 朝堂配色气泡、居中系统提示；轮次只在顶部显示「已用 x/6 轮」；
 * - 等待回复时显示「某某正在回话…」，不再占一整条消息；
 * - 回车发送 / Shift+回车换行 / 中文输入法组字时回车不发送；
 * - 只有消息区滚动，停在底部才跟随新消息；
 * - 手机键盘弹起时只把「消息区 + 状态提示 + 输入区」贴到可见视口（纯函数 + hook）；
 * - 失败显示「这条未得回音」+ 重试；模型未配给出「设置 → 模型」链接；
 * - 悬浮窗：桌面压暗模糊作底、四周留边、圆角阴影；手机全屏；Esc/关闭按钮关闭，
 *   点暗处不关；role=dialog + aria-modal + 焦点循环/归还 + 背后页面不滚动。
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
  send?: {
    notice: string | null;
    status: "done" | "failed";
    settingsPath?: string;
  };
  retry?: {
    notice: string | null;
    status: "done" | "failed" | "already-done";
    settingsPath?: string;
  };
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

interface SystemNotice {
  id: number;
  text: string;
}

function blankEntry(): Entry {
  return { loading: true, data: null, error: null, sending: false, retrying: null, summoning: false };
}

/** 悬浮私聊窗口：负责遮罩、无障碍、滚动锁定与焦点归还；内容由 ChatPanel 渲染。 */
export function ChatDialog({
  saveId,
  characterId,
  name,
  post,
  onClose,
}: {
  saveId: string;
  characterId?: string;
  name: string;
  post?: string;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  /**
   * 打开时记住触发按钮；关闭/卸载后把焦点还给它（条文第 9 条）。
   *
   * 必须在**渲染期**取：effect 里取会太晚——输入框的 `autoFocus` 在提交阶段
   * 已经先把焦点抢走，拿到的就是输入框而不是触发按钮。
   */
  const triggerRef = useRef<HTMLElement | null>(
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  useEffect(() => {
    const trigger = triggerRef.current;
    return () => {
      trigger?.focus?.();
    };
  }, []);

  // 窗口打开期间背后页面不滚动。
  useEffect(() => {
    const previousBodyOverflow = document.body.style.overflow;
    const previousHtmlOverflow = document.documentElement.style.overflow;
    document.body.style.overflow = "hidden";
    document.documentElement.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousBodyOverflow;
      document.documentElement.style.overflow = previousHtmlOverflow;
    };
  }, []);

  // Esc 关闭；点窗口外暗处**不**关闭（不监听遮罩点击）。
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    }
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  // Tab 只在窗口内循环。
  function trapFocus(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.key !== "Tab") return;
    const root = dialogRef.current;
    if (!root) return;
    const focusable = [
      ...root.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ].filter((element) => element.offsetParent !== null || element === document.activeElement);
    if (focusable.length === 0) {
      event.preventDefault();
      return;
    }
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    if (event.shiftKey && (document.activeElement === first || !root.contains(document.activeElement))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  return (
    <div className="fixed inset-0 z-50" data-testid="chat-overlay">
      {/* 压暗 + 模糊作底；点这里不关闭（避免误触丢草稿）。 */}
      <div aria-hidden="true" data-testid="chat-backdrop" className="absolute inset-0 bg-black/50 backdrop-blur-sm" />
      <div className="relative flex h-full w-full lg:p-8">
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-label={`与${name}对话`}
          onKeyDown={trapFocus}
          className="flex h-dvh w-full flex-col overflow-hidden border border-[var(--color-gold)]/40 bg-[var(--color-paper)] text-[var(--color-ink)] shadow-2xl lg:m-auto lg:h-[calc(100dvh-4rem)] lg:max-w-6xl lg:rounded-xl"
        >
          <ChatPanel saveId={saveId} characterId={characterId} name={name} post={post} onClose={onClose} />
        </div>
      </div>
    </div>
  );
}

function ChatPanel({
  saveId,
  characterId,
  name,
  post,
  onClose,
}: {
  saveId: string;
  characterId?: string;
  name: string;
  post?: string;
  onClose: () => void;
}) {
  /** 稳定 ID 优先；旧档没有稳定 ID 时用姓名，与服务层的兼容键保持一致。 */
  const key = characterId || name;
  const encoded = encodeURIComponent(key);
  const [entries, setEntries] = useState<Record<string, Entry>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [notices, setNotices] = useState<SystemNotice[]>([]);
  /** 「显示心声」偏好（默认开启；只影响心理活动的显示，不改消息原文）。 */
  const [showInnerVoice, setShowInnerVoice] = useState(true);
  const [portraitCollapsed, setPortraitCollapsed] = useState(false);
  const noticeSeq = useRef(0);
  const loaded = useRef<Set<string>>(new Set());
  const composing = useRef(false);
  const entry = entries[key] ?? blankEntry();
  const messagesRef = useRef<HTMLDivElement | null>(null);
  const stickToBottom = useRef(true);
  const chatBlockRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const focusedOnce = useRef(false);
  const naturalHeight = useRef(0);
  const [composerFocused, setComposerFocused] = useState(false);
  const composerLayout = useMobileComposer(composerFocused);
  const fixedStyle = composerFixedStyle(composerLayout);
  const { current: portrait } = usePortraitLibrary(saveId, characterId ?? name);

  const update = useCallback((target: string, fn: (current: Entry) => Entry) => {
    setEntries((prev) => updateChatEntry(prev, target, (current) => fn(current ?? blankEntry())));
  }, []);

  const pushNotice = useCallback((text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    noticeSeq.current += 1;
    setNotices((prev) => [...prev, { id: noticeSeq.current, text: trimmed }]);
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

  // 读取「显示心声」偏好，并监听设置页切换（同页 CustomEvent + 跨标签页 storage）。
  useEffect(() => {
    const storage = browserStorage();
    setShowInnerVoice(readShowInnerVoice(storage));
    const onStorage = (event: StorageEvent): void => {
      if (event.key === SHOW_INNER_VOICE_STORAGE_KEY) setShowInnerVoice(readShowInnerVoice(storage));
    };
    const onCustom = (event: Event): void => {
      const detail = (event as CustomEvent<boolean>).detail;
      if (typeof detail === "boolean") setShowInnerVoice(detail);
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(SHOW_INNER_VOICE_EVENT, onCustom);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(SHOW_INNER_VOICE_EVENT, onCustom);
    };
  }, []);

  // 只有消息区自己滚，而且只有停在底部（距底 < 40px）时才跟随新消息。
  useEffect(() => {
    const element = messagesRef.current;
    if (!element || !stickToBottom.current) return;
    element.scrollTop = element.scrollHeight;
  }, [entry.data?.messages, entry.sending, notices.length]);

  useEffect(() => {
    if (!fixedStyle && chatBlockRef.current) {
      naturalHeight.current = chatBlockRef.current.offsetHeight;
    }
  });

  // 打开窗口时焦点进入输入框（条文第 9 条）。输入框要等会话数据回来才挂载，
  // 所以用显式 focus 而不是依赖 autoFocus。
  useEffect(() => {
    if (focusedOnce.current || !entry.data) return;
    if (entry.data.rounds.mustSummonAgain) return;
    focusedOnce.current = true;
    inputRef.current?.focus();
  }, [entry.data]);

  function handleMessagesScroll(): void {
    const element = messagesRef.current;
    if (!element) return;
    stickToBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
  }

  async function send(): Promise<void> {
    const text = (drafts[key] ?? "").trim();
    if (!text || entry.sending || entry.data?.rounds.mustSummonAgain) return;
    const idempotency = newKey();
    update(key, (current) => ({ ...current, sending: true, error: null }));
    stickToBottom.current = true;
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
    stickToBottom.current = true;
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
        if (body.data.retry?.notice) pushNotice(body.data.retry.notice);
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
        if (body.ok) pushNotice("已再次召见");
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

  function onComposerKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key !== "Enter" || event.shiftKey) return;
    // 中文输入法选字时的回车只确认候选：isComposing（含 keyCode 229）一律不发。
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    void send();
  }

  const data = entry.data;
  const characterName = data?.character.name ?? name;
  const posts = data?.character.posts ?? [];
  const currentPost = posts.length > 0
    ? posts.map((p) => `${p.org} · ${p.post}`).join("／")
    : post ?? "暂无在任岗位";
  const draft = drafts[key] ?? "";
  const blockedByRounds = Boolean(data?.rounds.mustSummonAgain);
  const settingsPath = data?.model.settingsPath ?? "/settings/llm";
  const waiting = entry.sending || Boolean(data?.messages.some((message) => message.role === "character" && message.status === "pending"));

  return (
    <>
      <header className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--color-gold)]/25 px-4 py-3">
        <div className="min-w-0">
          <h2 className="truncate text-base font-medium tracking-widest">{characterName}</h2>
          <p className="mt-1 text-xs text-[var(--color-ink-soft)]">{currentPost}</p>
          <p className="mt-1 text-xs text-[var(--color-ink-soft)]" data-testid="chat-rounds">
            已用 {data?.rounds.used ?? 0}/{data?.rounds.limit ?? 6} 轮
            {data && data.rounds.summonNo > 1 ? ` · 第 ${data.rounds.summonNo} 次召见` : ""}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          {data ? (
            data.model.configured ? (
              <span className="hidden text-xs text-[var(--color-ink-soft)] sm:inline">模型已配置</span>
            ) : (
              <Link href={settingsPath} className="text-xs text-[var(--color-cinnabar)] underline">
                设置 → 模型
              </Link>
            )
          ) : null}
          <button type="button" onClick={onClose} aria-label="关闭对话"
            className="border border-[var(--color-gold)]/50 px-3 py-1.5 text-sm hover:bg-[var(--color-gold)]/10">
            关闭
          </button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col lg:flex-row lg:items-stretch">
        {/* 立绘：桌面在左（2:3 撑满窗口高）；手机在上、可收起（条文第 7/9 条） */}
        <div
          className={`${portraitCollapsed ? "hidden" : "flex"} relative min-h-0 shrink-0 flex-col items-center justify-center border-b border-[var(--color-gold)]/20 px-2 py-2 lg:flex lg:w-[min(20rem,34%)] lg:border-b-0 lg:border-r lg:px-3 lg:py-3`}
        >
          <div className="flex h-[28dvh] max-h-72 w-full items-center justify-center lg:h-full lg:max-h-none">
            <PortraitImage saveId={saveId} portrait={portrait} name={characterName} crop="full" heightDriven />
          </div>
          <button type="button" onClick={() => setPortraitCollapsed(true)}
            className="absolute right-2 top-2 border border-[var(--color-gold)]/40 bg-[var(--color-paper)] px-1.5 py-0.5 text-[10px] text-[var(--color-ink-soft)] lg:hidden">
            收起立绘
          </button>
        </div>

        {/* 对话块：手机键盘弹起时，只有这一块整体贴到可见视口（条文第 5 条）。 */}
        <div className="relative flex min-h-0 flex-1 flex-col">
          {fixedStyle && (
            <div aria-hidden="true" className="lg:hidden" style={{ minHeight: naturalHeight.current }} />
          )}
          <div
            ref={chatBlockRef}
            data-testid="chat-composer-block"
            style={fixedStyle ?? undefined}
            className={`flex min-h-0 flex-1 flex-col bg-[var(--color-paper)] ${fixedStyle ? "z-30 shadow-2xl" : ""}`}
          >
            {portraitCollapsed && (
              <button type="button" onClick={() => setPortraitCollapsed(false)}
                className="mx-4 mt-2 self-start text-xs text-[var(--color-gold)] underline lg:hidden">
                展开立绘
              </button>
            )}

            <div ref={messagesRef} onScroll={handleMessagesScroll} data-testid="chat-messages"
              className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3">
              {entry.loading && <p className="text-sm text-[var(--color-ink-soft)]">正在读取会话…</p>}
              {entry.error && (
                <p role="alert" className="border-l-2 border-[var(--color-cinnabar)] pl-2 text-sm text-[var(--color-cinnabar)]">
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
                <ul className="space-y-3" aria-label="对话消息">
                  {data.messages.map((message) => {
                    if (message.status === "pending") {
                      // 等待提示统一显示在消息区底部（条文第 2 条），不占一条消息。
                      return null;
                    }
                    if (message.role === "player") {
                      return (
                        <li key={message.id} className="flex justify-end">
                          <p className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-sm border border-[var(--color-gold)]/40 bg-[var(--color-gold)]/15 px-3 py-2 text-sm leading-6">
                            {message.body}
                          </p>
                        </li>
                      );
                    }
                    if (message.status === "failed") {
                      return (
                        <li key={message.id} className="flex justify-start">
                          <div className="max-w-[85%] rounded-2xl rounded-bl-sm border border-[var(--color-cinnabar)]/40 bg-[var(--color-cinnabar)]/5 px-3 py-2 text-sm">
                            <p className="text-[var(--color-cinnabar)]" title={message.error ?? ""}>这条未得回音</p>
                            <div className="mt-1 flex flex-wrap items-center gap-3 text-xs">
                              <button type="button" onClick={() => void retry(message.id)}
                                disabled={entry.retrying === message.id}
                                className="border border-[var(--color-gold)]/50 px-2 py-0.5 disabled:opacity-40">
                                {entry.retrying === message.id ? "重试中…" : "重试"}
                              </button>
                              {!data.model.configured && (
                                <Link href={settingsPath} className="text-[var(--color-cinnabar)] underline">
                                  设置 → 模型
                                </Link>
                              )}
                            </div>
                          </div>
                        </li>
                      );
                    }
                    return (
                      <li key={message.id} className="flex justify-start">
                        <div className="max-w-[85%] rounded-2xl rounded-bl-sm border border-[var(--color-ink-soft)]/20 bg-[var(--color-paper-deep)] px-3 py-2 text-sm leading-6">
                          <CharacterBubbleBody body={message.body} showInnerVoice={showInnerVoice} />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}

              {waiting && (
                <p role="status" data-testid="chat-waiting" className="text-center text-xs text-[var(--color-ink-soft)]">
                  {characterName}正在回话…
                </p>
              )}
              {notices.map((notice) => (
                <p key={notice.id} className="text-center text-xs text-[var(--color-ink-soft)]">{notice.text}</p>
              ))}
            </div>

            <div className="shrink-0 border-t border-[var(--color-gold)]/25 px-4 py-3">
              {blockedByRounds ? (
                <div className="text-sm">
                  <p className="text-[var(--color-cinnabar)]">
                    本次召见已满 {data?.rounds.limit ?? 6} 轮。同一会话内需显式「再次召见」才能继续。
                  </p>
                  <button type="button" onClick={() => void summonAgain()} disabled={entry.summoning}
                    className="mt-2 border border-[var(--color-gold)] px-3 py-1.5 disabled:opacity-40">
                    {entry.summoning ? "正在另起一段…" : "再次召见"}
                  </button>
                </div>
              ) : (
                <>
                  <label className="block text-xs text-[var(--color-ink-soft)]" htmlFor={`chat-input-${key}`}>
                    对{characterName}说话（草稿按人物分别保留）
                  </label>
                  <div className="mt-1 flex items-center gap-2">
                    <textarea
                      id={`chat-input-${key}`}
                      data-testid="chat-input"
                      ref={inputRef}
                      rows={2}
                      value={draft}
                      onFocus={() => setComposerFocused(true)}
                      onBlur={() => setComposerFocused(false)}
                      onChange={(event) => writeDraft(key, event.target.value)}
                      onKeyDown={onComposerKeyDown}
                      onCompositionStart={() => { composing.current = true; }}
                      onCompositionEnd={() => { composing.current = false; }}
                      placeholder="写一句…"
                      className="min-h-[3.25rem] flex-1 resize-none border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1.5 text-base leading-6 outline-none focus:border-[var(--color-gold)] lg:text-sm"
                    />
                    <button type="button" data-testid="chat-send"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => void send()}
                      disabled={!draft.trim() || entry.sending || entry.loading}
                      className="shrink-0 border border-[var(--color-gold)] px-3 py-2 text-sm disabled:opacity-40">
                      {entry.sending ? "等待回复…" : "发送"}
                    </button>
                  </div>
                  <p className="mt-1 text-xs text-[var(--color-ink-soft)]">
                    回车发送，Shift+回车换行；聊天不推进一旬，也不改世界数值。
                  </p>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

/**
 * 角色气泡正文：按 SPEC §4.9「动作与心理活动」分段显示。
 *
 * - 台词：正常字（`whitespace-pre-wrap` 保留换行）；
 * - 动作：浅色小字，保留全角圆括号；
 * - 心理活动：浅色斜体 + 前置小「心」字；「显示心声」关闭时只隐藏这一段。
 *
 * 解析只是显示层：消息原文（含标记）已按原样入库，这里不改写、不重排、不执行。
 */
function CharacterBubbleBody({ body, showInnerVoice }: { body: string; showInnerVoice: boolean }) {
  const segments = parseStageDirections(body);
  if (segments.length === 0) {
    return <p className="whitespace-pre-wrap">{body}</p>;
  }
  return (
    <div className="space-y-1">
      {segments.map((segment, index) => {
        if (segment.kind === "speech") {
          return (
            <p key={`${index}-speech`} className="whitespace-pre-wrap">{segment.text}</p>
          );
        }
        if (segment.kind === "action") {
          return (
            <p key={`${index}-action`} data-stage="action"
              className="whitespace-pre-wrap text-xs leading-5 text-[var(--color-ink-soft)]">
              （{segment.text}）
            </p>
          );
        }
        if (!showInnerVoice) return null;
        return (
          <p key={`${index}-inner`} data-stage="inner"
            className="whitespace-pre-wrap text-xs italic leading-5 text-[var(--color-gold)]">
            <span className="mr-1 not-italic" aria-hidden="true">心</span>
            〔{segment.text}〕
          </p>
        );
      })}
    </div>
  );
}

/** 16 字节随机键，与组织面板保持同一做法。 */
function newKey(): string {
  const bytes = new Uint8Array(8);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
