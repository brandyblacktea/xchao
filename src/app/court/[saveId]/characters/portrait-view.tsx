"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  PORTRAIT_ASPECT_CSS,
  placeholderText,
  type PortraitRow,
} from "@/lib/portrait/core";
import { isCurrentTicket, issueTicket, type RequestClock } from "@/lib/portrait/request";

/**
 * 立绘组件（SPEC §3.9、R15）。
 *
 * 三个用处分同一套渲染规则：
 * - 成员卡：可裁半身（`crop="bust"`）；
 * - 人物详情：完整展示，不挤压（`crop="full"`）；
 * - 会议参会者缩略图（R15）：小尺寸、保持比例、可横向滚动。
 *
 * 纪律：
 * 1. **比例只从 `PORTRAIT_ASPECT_CSS` 来**，组件里不写死 `aspect-[2/3]`；
 * 2. **缺图就是姓名占位**，绝不显示一张被拉伸的图或别人的脸；
 * 3. 图片失败（404/网络）时退回占位，不显示裂图。
 */

interface PortraitLibraryResponse {
  ok: boolean;
  data?: { library: { current: PortraitRow | null; all: PortraitRow[]; missingReason?: string } };
}

/**
 * 取某个人的形象库。
 *
 * 为什么每次 `name` 变化都重新取：换人看详情时必须换成那个人的图，
 * 缓存别人的图是「显示错人」，比慢一点更糟。
 *
 * 为什么要 `version`：人物详情的大立绘与下方「形象管理」是两处渲染。
 * 若各自持有一份状态，在管理里切换后**大图不会跟着变**（刷新才变）——
 * 这正是页面验收抓到的那条。现在由上层传一个版本号下来，切换后自增，
 * 两处一起重新取。
 *
 * **请求代次（审阅 F4）**：只检查「组件是否存活」不够。换人时组件被复用，
 * 旧请求依然能 `setState`——于是出现「A 的图显示在 B 名下」：
 *
 * 1. 打开 A，`GET ?character=A` 发出（慢）；
 * 2. 切到 B，`GET ?character=B` 发出（快），B 的图先到并显示；
 * 3. A 的响应迟到，`setState` 把 B 的图换成 A 的，而标题仍是 B。
 *
 * 现在每次请求带一个自增代次，**只有代次仍是最新的响应才允许写入状态**；
 * 换人时立刻清空旧状态（不显示上一个人的图），旧响应一律丢弃。
 */
export function usePortraitLibrary(saveId: string, characterKey: string | null, version = 0): {
  current: PortraitRow | null;
  all: PortraitRow[];
  missingReason?: string;
  reload: () => void;
  loading: boolean;
  error: string | null;
} {
  const [state, setState] = useState<{
    current: PortraitRow | null;
    all: PortraitRow[];
    missingReason?: string;
  }>({ current: null, all: [] });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /**
   * 请求代次：每发一次请求 +1。收尾时比对，过期响应不写入。
   *
   * 用 ref 而不是 state：代次不参与渲染，写 state 会多一轮无意义的重渲，
   * 而且并发时 state 的值在闭包里是旧的（读不到最新代次）。
   */
  const clock = useRef<RequestClock>({ gen: 0, identity: "" });

  const load = useCallback(async (): Promise<void> => {
    // 代次 +1 并记下身份；只有「代次仍最新且身份没变」的响应可以写入
    const issued = issueTicket(clock.current, saveId, characterKey, version);
    clock.current = issued.clock;
    const ticket = issued.ticket;

    if (!characterKey) {
      // 没有人物：立刻清空，且这一代就是最新的一代（旧响应自然作废）
      setState({ current: null, all: [] });
      setLoading(false);
      return;
    }

    // **换人就先清空**：宁可短暂显示占位，也不显示上一个人的图。
    setState({ current: null, all: [] });
    setLoading(true);

    try {
      const res = await fetch(
        `/api/saves/${saveId}/portraits?character=${encodeURIComponent(characterKey)}`,
        { cache: "no-store" },
      );
      const body = (await res.json()) as PortraitLibraryResponse;
      // 过期响应：代次已变，或身份已变（同代次也不该写到别人身上）
      if (!isCurrentTicket(clock.current, ticket)) return;
      if (!body.ok || !body.data) {
        setError("读取形象失败");
        setState({ current: null, all: [] });
        return;
      }
      setError(null);
      setState(body.data.library);
    } catch (e) {
      if (!isCurrentTicket(clock.current, ticket)) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (isCurrentTicket(clock.current, ticket)) setLoading(false);
    }
  }, [saveId, characterKey, version]);

  useEffect(() => {
    void load();
    // 卸载时让所有在途响应失效（组件本身可能被复用，所以还要比代次）
    return () => {
      clock.current = { ...clock.current, gen: clock.current.gen + 1 };
    };
  }, [load]);

  return { ...state, reload: () => void load(), loading, error };
}

/** 图片 URL：走带鉴权的路由，不直接暴露存储路径。 */
export function portraitUrl(saveId: string, portraitId: string): string {
  return `/api/saves/${saveId}/portraits/${portraitId}`;
}

/**
 * 一张立绘。
 *
 * `crop="bust"`（半身）用 `object-cover` + `object-top`：竖向立绘裁上半身时
 * 保的是「头在上半部分」，所以从顶部对齐，而不是居中（居中常把脸切掉一半）。
 * 比例容器固定 2:3，图片用 `object-cover` 填满——**容器比例与图片比例一致**，
 * 所以不会拉伸。
 */
export function PortraitImage({
  saveId,
  portrait,
  name,
  crop = "full",
  fit = "cover",
  natural = false,
  className = "",
  /**
   * 高度驱动：桌面并列布局里，立绘栏要**跟聊天面板一样高**。
   * 打开这个开关后图片不再用 `w-full` 撑宽，而是 `h-full w-auto` ——
   * 宽度由高度按 2:3 算出，所以既同高又不变形（审阅 F1）。
   */
  heightDriven = false,
}: {
  saveId: string;
  portrait: PortraitRow | null;
  name: string;
  crop?: "full" | "bust";
  /** 图片在框内的适配方式：`contain` 完整显示不裁切（手机对话窗用）。 */
  fit?: "cover" | "contain";
  /** 放大查看用：不套 2:3 框，按原图比例、尽量大（不裁切）。 */
  natural?: boolean;
  className?: string;
  heightDriven?: boolean;
}) {
  const [broken, setBroken] = useState(false);
  // 换图时重置失败标记（否则上一张坏了以后，新图也一律显示占位）
  const currentId = portrait?.id ?? null;
  useEffect(() => {
    setBroken(false);
  }, [currentId]);

  // 高度驱动时：`h-full` 定住高度，`aspectRatio` 决定宽度 → 固定 2:3 框、既不拉伸也与聊天面板同高。
  // 不写 `max-w-full`：否则桌面窄栏会把宽度压小、框不再是 2:3（2026-10-31 站主追加）。
  const size = natural ? "h-auto w-auto max-h-[90dvh] max-w-[90vw]" : heightDriven ? "h-full w-auto" : "w-full";
  const style = natural ? undefined : { aspectRatio: PORTRAIT_ASPECT_CSS };

  if (!portrait || broken) {
    return (
      <div
        style={style}
        aria-label={`${name}（暂无立绘，显示姓名占位）`}
        role="img"
        className={`flex items-center justify-center border border-[var(--color-gold)]/30 bg-[var(--color-paper)] text-[var(--color-ink-soft)] ${size} ${className}`}
      >
        <span className="text-2xl font-medium tracking-widest">{placeholderText(name)}</span>
      </div>
    );
  }

  return (
    // 用 <img> 而不是 next/image：图片走带鉴权的路由，需要 cookie；
    // 且宽高已知（入库时读过文件头），不会跳版。
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={portraitUrl(saveId, portrait.id)}
      alt={`${name}的立绘（${portrait.outfit}·${portrait.expression}·${portrait.state}）`}
      width={portrait.width}
      height={portrait.height}
      style={style}
      onError={() => setBroken(true)}
      className={`border border-[var(--color-gold)]/30 bg-[var(--color-paper)] ${fit === "contain" ? "object-contain" : "object-cover"} ${size} ${crop === "bust" ? "object-top" : "object-center"} ${className}`}
    />
  );
}

/**
 * 可点击的立绘（点击进入聊天，SPEC §3.9 / §4.9）。
 *
 * 无图时**仍然可点**：占位块本身也是入口（§4.9「无立绘时保留名字／聊天按钮入口」）。
 * 键盘可达（`<button>` + `aria-label`）。
 */
export function ClickablePortrait({
  saveId,
  portrait,
  name,
  crop = "full",
  onChat,
  className = "",
  heightDriven = false,
}: {
  saveId: string;
  portrait: PortraitRow | null;
  name: string;
  crop?: "full" | "bust";
  onChat: () => void;
  className?: string;
  heightDriven?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onChat}
      aria-label={`与${name}对话`}
      className={`block w-full cursor-pointer text-left transition-opacity hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-gold)] ${heightDriven ? "flex h-full items-start justify-center" : ""} ${className}`}
    >
      <PortraitImage saveId={saveId} portrait={portrait} name={name} crop={crop} heightDriven={heightDriven} />
    </button>
  );
}

/**
 * 会议顶部的参会者缩略图条（R15）。
 *
 * 规格逐条：
 * - 在**对话框最上方、发言区上方**横向排列；
 * - 附姓名以识别人；
 * - **同人兼任仍只显示一次**（按 characterId 去重，不按任职）；
 * - 名单与当前会议一致（由调用方传参会人）；
 * - 人数多时横向滚动，**手机端不撑出页面**（`overflow-x-auto` + `min-w-0`）；
 * - 缩略图保持人物比例、不拉伸（复用 `PortraitImage`）。
 */
export function MeetingParticipantStrip({
  saveId,
  participants,
}: {
  saveId: string;
  participants: { characterId: string; characterName: string; departed?: boolean }[];
}) {
  // 同人兼任只显示一次
  const unique = useMemo(() => {
    const seen = new Set<string>();
    return participants.filter((p) => {
      if (seen.has(p.characterId)) return false;
      seen.add(p.characterId);
      return true;
    });
  }, [participants]);

  if (unique.length === 0) return null;

  return (
    <div className="min-w-0 border-b border-[var(--color-gold)]/25 pb-2" aria-label="参会者立绘">
      <ul className="flex items-start gap-2 overflow-x-auto pb-1">
        {unique.map((p) => (
          <li key={p.characterId} className="shrink-0">
            <PortraitThumb saveId={saveId} characterId={p.characterId} name={p.characterName} departed={p.departed} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** 缩略图：固定宽度，高度按 2:3 自然得出（不写死高度）。 */
function PortraitThumb({
  saveId,
  characterId,
  name,
  departed,
}: {
  saveId: string;
  characterId: string;
  name: string;
  departed?: boolean;
}) {
  const { current } = usePortraitLibrary(saveId, characterId);
  return (
    <figure className="w-16 text-center">
      <div className={departed ? "opacity-50" : ""}>
        <PortraitImage saveId={saveId} portrait={current} name={name} crop="bust" className="w-16" />
      </div>
      <figcaption className="mt-1 truncate text-[10px] text-[var(--color-ink-soft)]" title={name}>
        {name}
      </figcaption>
    </figure>
  );
}
