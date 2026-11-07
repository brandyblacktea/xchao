"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";

import { chatDraftStorageKey, restoreChatDraft, updateChatEntry } from "@/lib/chat/core";
import { useOralDecrees } from "@/lib/workflow/use-oral-decrees";
import type { WorkflowFailureInfo } from "@/lib/workflow/ui";
import { useShowInnerVoice } from "@/lib/chat/use-show-inner-voice";
import { composerFixedStyle } from "@/lib/ui/mobile-composer";
import { chatEscapeTarget } from "@/lib/ui/chat-overlay-escape";
import { useMobileComposer } from "@/lib/ui/use-mobile-composer";

import { ChatWardrobe } from "./chat-wardrobe";
import { OralDecreePanel, type OralDecreeRoster } from "./oral-decree-panel";
import { PortraitImage, usePortraitLibrary } from "./portrait-view";
import { StageTextBody } from "./stage-text";

/**
 * 角色单聊：悬浮私聊窗口（SPEC §4.9 第 1–7、9 条，2026-10-31 产品方确认）。
 *
 * 纪律（保留 P2-1 的全部现有行为）：
 * - 会话按**稳定人物键**取：同一人物兼任多个部门仍是同一个会话；
 * - 每个会话的草稿写 sessionStorage，切换人物/关闭窗口都不丢；
 * - 消息与发送结果都写回**发起请求的那个会话键**，晚到的回复不会串到当前人物；
 * - 模型未配/回复失败时保留玩家消息，只对失败的那条角色回复提供重试；
 * - 同一会话可连续交谈，不设轮数上限。
 *
 * 本次新增的交互（条文 1–7、9）：
 * - 朝堂配色气泡、居中系统提示；轮次只在顶部显示「已聊 N 轮」；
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
    limit: number | null;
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
  submittedText: string | null;
  retrying: string | null;
}

interface SystemNotice {
  id: number;
  text: string;
}

function blankEntry(): Entry {
  return { loading: true, data: null, error: null, sending: false, submittedText: null, retrying: null };
}

/** 悬浮私聊窗口：负责遮罩、无障碍、滚动锁定与焦点归还；内容由 ChatPanel 渲染。 */
export function ChatDialog({
  saveId,
  characterId,
  name,
  post,
  onClose,
  roster,
}: {
  saveId: string;
  characterId?: string;
  name: string;
  post?: string;
  onClose: () => void;
  roster?: OralDecreeRoster;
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
          className="relative flex h-dvh w-full flex-col overflow-hidden border border-[var(--color-gold)]/40 bg-[var(--color-paper)] text-[var(--color-ink)] shadow-2xl lg:m-auto lg:h-[calc(100dvh-4rem)] lg:max-w-6xl lg:rounded-xl"
        >
          <ChatPanel saveId={saveId} characterId={characterId} name={name} post={post} onClose={onClose} roster={roster} />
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
  roster,
}: {
  saveId: string;
  characterId?: string;
  name: string;
  post?: string;
  onClose: () => void;
  roster?: OralDecreeRoster;
}) {
  /** 稳定 ID 优先；旧档没有稳定 ID 时用姓名，与服务层的兼容键保持一致。 */
  const key = characterId || name;
  const encoded = encodeURIComponent(key);
  const [entries, setEntries] = useState<Record<string, Entry>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [notices, setNotices] = useState<SystemNotice[]>([]);
  /** 「显示心声」偏好（默认开启；与会议面板共用同一设置）。 */
  const showInnerVoice = useShowInnerVoice();
  const [portraitCollapsed, setPortraitCollapsed] = useState(false);
  /** 立绘放大层：叠加在对话窗之上，Esc 先关它、再关对话窗。 */
  const [zoomOpen, setZoomOpen] = useState(false);
  const [wardrobeOpen, setWardrobeOpen] = useState(false);
  const [oralOpen, setOralOpen] = useState(false);
  const [oralMessageErrors, setOralMessageErrors] = useState<Record<string, WorkflowFailureInfo>>({});
  const [oralSummonError, setOralSummonError] = useState<WorkflowFailureInfo | null>(null);
  const portraitButtonRef = useRef<HTMLButtonElement | null>(null);
  const zoomCloseRef = useRef<HTMLButtonElement | null>(null);
  const wardrobeButtonRef = useRef<HTMLButtonElement | null>(null);
  const oralButtonRef = useRef<HTMLButtonElement | null>(null);
  const noticeSeq = useRef(0);
  const loaded = useRef<Set<string>>(new Set());
  const composing = useRef(false);
  const sendingKeys = useRef(new Set<string>());
  const latestDrafts = useRef<Record<string, string>>({});
  const entry = entries[key] ?? blankEntry();
  const oral = useOralDecrees(saveId, entry.data?.conversation.id ?? null);
  const messagesRef = useRef<HTMLDivElement | null>(null);
  const stickToBottom = useRef(true);
  const chatBlockRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const focusedOnce = useRef(false);
  const naturalHeight = useRef(0);
  const [composerFocused, setComposerFocused] = useState(false);
  const composerLayout = useMobileComposer(composerFocused);
  const fixedStyle = composerFixedStyle(composerLayout);
  const { current: portrait, all: portraits, reload: reloadPortraits } = usePortraitLibrary(saveId, characterId ?? name);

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
    latestDrafts.current[target] = value;
    setDrafts((prev) => ({ ...prev, [target]: value }));
    try {
      sessionStorage.setItem(chatDraftStorageKey(saveId, target), value);
    } catch {
      // 浏览器禁用 storage 时只保留内存草稿；不影响会话本身。
    }
  }, [saveId]);

  // 请求可能在窗口关闭后才失败：优先读取此时的草稿，避免覆盖重新打开后输入的内容。
  function restoreDraft(target: string, text: string): void {
    let current = latestDrafts.current[target] ?? "";
    try {
      current = sessionStorage.getItem(chatDraftStorageKey(saveId, target)) ?? current;
    } catch {
      // 无 storage 时使用最新的内存草稿。
    }
    writeDraft(target, restoreChatDraft(text, current));
  }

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

  // 放大层/换装面板打开时，Esc 在 window 捕获阶段先按顺序关闭它们（放大层 → 换装面板），
  // 阻止对话窗的 Esc 关闭；两者都关掉后，下一次 Esc 才轮到对话窗。
  useEffect(() => {
    if (!zoomOpen && !wardrobeOpen && !oralOpen) return;
    if (zoomOpen) zoomCloseRef.current?.focus();
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== "Escape") return;
      const target = chatEscapeTarget(zoomOpen, wardrobeOpen, oralOpen);
      if (target === "dialog") return; // 各层都关了：交给 ChatDialog 关对话窗
      event.preventDefault();
      event.stopPropagation();
      if (target === "zoom") {
        setZoomOpen(false);
        portraitButtonRef.current?.focus();
      } else if (target === "wardrobe") {
        setWardrobeOpen(false);
        wardrobeButtonRef.current?.focus();
      } else {
        setOralOpen(false);
        oralButtonRef.current?.focus();
      }
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [zoomOpen, wardrobeOpen, oralOpen]);

  function closeZoom(): void {
    setZoomOpen(false);
    portraitButtonRef.current?.focus();
  }

  function closeWardrobe(): void {
    setWardrobeOpen(false);
    wardrobeButtonRef.current?.focus();
  }

  async function createSummonOral(): Promise<void> {
    const characterKey = data?.conversation.characterId ?? key;
    const result = await oral.createSummon(characterKey);
    if (result.ok) {
      setOralSummonError(null);
      setOralOpen(true);
    } else if (result.info) {
      // fail closed：把服务端原因（如「未识别到具体交办」）显示在主入口旁，不建草稿。
      setOralSummonError(result.info);
    }
  }

  async function createOralFor(messageId: string): Promise<void> {
    const characterKey = data?.conversation.characterId ?? key;
    const result = await oral.createSingle(characterKey, messageId);
    if (result.ok) {
      setOralMessageErrors((prev) => {
        const next = { ...prev };
        delete next[messageId];
        return next;
      });
      setOralOpen(true);
    } else if (result.info) {
      setOralMessageErrors((prev) => ({ ...prev, [messageId]: result.info! }));
    }
  }

  // 打开窗口时焦点进入输入框（条文第 9 条）。输入框要等会话数据回来才挂载，
  // 所以用显式 focus 而不是依赖 autoFocus。
  useEffect(() => {
    if (focusedOnce.current || !entry.data) return;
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
    if (!text || entry.loading || !entry.data || sendingKeys.current.has(key)) return;
    const idempotency = newKey();
    sendingKeys.current.add(key);
    update(key, (current) => ({ ...current, sending: true, submittedText: text, error: null }));
    writeDraft(key, "");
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
          submittedText: null,
          data: body.data!,
          error: body.ok ? null : body.error ?? "角色回复生成失败",
        }));
      } else {
        restoreDraft(key, text);
        update(key, (current) => ({
          ...current,
          sending: false,
          submittedText: null,
          error: `${body.error ?? "发送失败"}；原文已放回输入框`,
        }));
      }
    } catch (error) {
      // 尚未拿到服务端记录时撤回临时气泡，并恢复原文；新写的草稿也必须保留。
      restoreDraft(key, text);
      update(key, (current) => ({
        ...current,
        sending: false,
        submittedText: null,
        error: `${error instanceof Error ? error.message : String(error)}；原文已放回输入框`,
      }));
    } finally {
      sendingKeys.current.delete(key);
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
  const settingsPath = data?.model.settingsPath ?? "/settings/llm";
  const waiting = entry.sending || Boolean(data?.messages.some((message) => message.role === "character" && message.status === "pending"));

  return (
    <>
      <header className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--color-gold)]/25 px-4 py-3">
        <div className="min-w-0">
          <h2 className="truncate text-base font-medium tracking-widest">{characterName}</h2>
          <p className="mt-1 text-xs text-[var(--color-ink-soft)]">{currentPost}</p>
          <p className="mt-1 text-xs text-[var(--color-ink-soft)]" data-testid="chat-rounds">
            已聊 {data?.rounds.used ?? 0} 轮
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
          <button type="button" data-testid="oral-summon"
            disabled={!data || oral.busy !== null}
            onClick={() => void createSummonOral()}
            className="border border-[var(--color-gold)]/60 bg-[var(--color-gold)]/10 px-3 py-1.5 text-sm hover:bg-[var(--color-gold)]/20 disabled:opacity-40">
            {oral.busy === "create:summon" ? "解析中…" : "传口谕"}
          </button>
          <button type="button" ref={oralButtonRef}
            onClick={() => { setOralOpen(true); }}
            data-testid="open-oral-decrees"
            className="border border-[var(--color-gold)]/50 px-3 py-1.5 text-sm hover:bg-[var(--color-gold)]/10">
            口谕草稿{oral.drafts.length > 0 ? `（${oral.drafts.length}）` : ""}
          </button>
          <button type="button" ref={wardrobeButtonRef} onClick={() => setWardrobeOpen(true)}
            data-testid="open-wardrobe"
            className="border border-[var(--color-gold)]/50 px-3 py-1.5 text-sm hover:bg-[var(--color-gold)]/10">
            换装
          </button>
          <button type="button" onClick={onClose} aria-label="关闭对话"
            className="border border-[var(--color-gold)]/50 px-3 py-1.5 text-sm hover:bg-[var(--color-gold)]/10">
            关闭
          </button>
        </div>
      </header>

      {oralSummonError && (
        <div role="alert" data-testid="oral-summon-error"
          className="shrink-0 border-b border-[var(--color-cinnabar)]/30 bg-[var(--color-cinnabar)]/5 px-4 py-2 text-sm text-[var(--color-cinnabar)]">
          <p>{oralSummonError.message}</p>
          {oralSummonError.kind === "not_configured" && (
            <Link href={oralSummonError.settingsPath ?? settingsPath} className="mt-1 inline-block underline">
              设置 → 模型
            </Link>
          )}
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col lg:flex-row lg:items-stretch">
        {/* 立绘：桌面在左（2:3 撑满窗口高）；手机在上、可收起（条文第 7/9 条） */}
        <div
          className={`${portraitCollapsed ? "hidden" : "flex"} relative min-h-0 shrink-0 flex-col items-center justify-center border-b border-[var(--color-gold)]/20 px-2 py-2 lg:flex lg:w-auto lg:border-b-0 lg:border-r lg:px-3 lg:py-3`}
        >
          <div data-testid="chat-portrait"
            className="flex h-[40dvh] w-full items-center justify-center bg-[var(--color-paper)] lg:h-full lg:max-w-[calc(40vw-1.6rem)]">
            <button
              type="button"
              ref={portraitButtonRef}
              onClick={() => setZoomOpen(true)}
              disabled={!portrait}
              aria-label={`放大查看${characterName}的立绘`}
              data-testid="chat-portrait-button"
              className="flex h-full items-center justify-center focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-gold)] disabled:cursor-default"
            >
              <PortraitImage saveId={saveId} portrait={portrait} name={characterName} crop="full" fit="contain" heightDriven
                className="chat-portrait-capped" />
            </button>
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
              className="min-h-0 flex-1 space-y-3 overflow-x-hidden overflow-y-auto px-4 py-3">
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
              {!entry.loading && data && data.messages.length === 0 && !entry.submittedText && (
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
                      const existingOral = message.status === "done" ? oral.findForMessage(message.id) : undefined;
                      const oralError = oralMessageErrors[message.id] ?? null;
                      return (
                        <li key={message.id} className="flex flex-col items-end gap-1">
                          <p className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-sm border border-[var(--color-gold)]/40 bg-[var(--color-gold)]/15 px-3 py-2 text-sm leading-6 [overflow-wrap:anywhere]">
                            {message.body}
                          </p>
                          {message.status === "done" && (
                            <div className="flex max-w-[85%] flex-wrap items-center justify-end gap-2 text-xs">
                              <details className="relative" data-testid={`oral-menu-${message.id}`}>
                                <summary
                                  data-testid={`oral-menu-toggle-${message.id}`}
                                  aria-label="本条更多操作"
                                  className="cursor-pointer list-none border border-[var(--color-gold)]/40 px-2 py-0.5 text-[var(--color-ink-soft)] hover:text-[var(--color-gold)] [&::-webkit-details-marker]:hidden">
                                  ⋯
                                </summary>
                                <div className="absolute right-0 z-20 mt-1 w-44 border border-[var(--color-gold)]/40 bg-[var(--color-paper)] p-1 shadow-lg">
                                  <button
                                    type="button"
                                    data-testid={`oral-action-${message.id}`}
                                    disabled={oral.busy !== null}
                                    onClick={() => {
                                      if (existingOral) {
                                        setOralOpen(true);
                                      } else {
                                        void createOralFor(message.id);
                                      }
                                    }}
                                    className="block w-full whitespace-nowrap px-2 py-1 text-left text-xs text-[var(--color-ink-soft)] hover:bg-[var(--color-gold)]/10 disabled:opacity-40"
                                  >
                                    {oral.busy === `create:${message.id}`
                                      ? "解析中…"
                                      : existingOral
                                        ? "查看本条口谕"
                                        : "就本条成谕（高级）"}
                                  </button>
                                </div>
                              </details>
                              {oralError && (
                                <span role="alert" className="text-[var(--color-cinnabar)]">
                                  {oralError.message}
                                  {oralError.kind === "not_configured" && (
                                    <Link href={oralError.settingsPath ?? settingsPath} className="ml-1 underline">
                                      设置 → 模型
                                    </Link>
                                  )}
                                </span>
                              )}
                            </div>
                          )}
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
                        <div className="max-w-[85%] min-w-0 rounded-2xl rounded-bl-sm border border-[var(--color-ink-soft)]/20 bg-[var(--color-paper-deep)] px-3 py-2 text-sm leading-6 [overflow-wrap:anywhere]">
                          <StageTextBody body={message.body} showInnerVoice={showInnerVoice} />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}

              {entry.submittedText && (
                <div className="flex justify-end" data-testid="chat-submitted-message">
                  <p className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-sm border border-[var(--color-gold)]/40 bg-[var(--color-gold)]/15 px-3 py-2 text-sm leading-6">
                    {entry.submittedText}
                  </p>
                </div>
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
            </div>
          </div>
        </div>
      </div>
      <OralDecreePanel
        open={oralOpen}
        saveId={saveId}
        conversationId={entry.data?.conversation.id ?? ""}
        drafts={oral.drafts}
        loading={oral.loading}
        busy={oral.busy}
        failure={oral.failure}
        loadError={oral.loadError}
        onReload={() => void oral.reload()}
        onClose={() => { setOralOpen(false); oralButtonRef.current?.focus(); }}
        onUpdate={async (draft, title, oracleText) => (await oral.update(draft, title, oracleText)).ok}
        onWithdraw={async (draft) => (await oral.withdraw(draft)).ok}
        onReject={async (draft) => (await oral.reject(draft)).ok}
        roster={roster}
      />
      {wardrobeOpen && (
        <ChatWardrobe
          saveId={saveId}
          characterKey={key}
          name={characterName}
          all={portraits}
          currentId={portrait?.id ?? null}
          onChanged={reloadPortraits}
          onClose={closeWardrobe}
        />
      )}
      {zoomOpen && portrait && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="放大查看立绘"
          data-testid="portrait-zoom"
          className="fixed inset-0 z-[60] flex items-center justify-center overflow-auto bg-black/75 p-4"
          onClick={closeZoom}
        >
          <button
            type="button"
            ref={zoomCloseRef}
            onClick={(event) => { event.stopPropagation(); closeZoom(); }}
            className="absolute right-4 top-4 z-10 border border-[var(--color-gold)]/60 bg-[var(--color-paper)] px-3 py-1.5 text-sm text-[var(--color-ink)] hover:bg-[var(--color-gold)]/10"
          >
            关闭
          </button>
          <div className="max-h-full max-w-full" onClick={(event) => event.stopPropagation()}>
            <PortraitImage
              saveId={saveId}
              portrait={portrait}
              name={characterName}
              crop="full"
              fit="contain"
              natural
            />
          </div>
        </div>
      )}
    </>
  );
}

/** 16 字节随机键，与组织面板保持同一做法。 */
function newKey(): string {
  const bytes = new Uint8Array(8);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
