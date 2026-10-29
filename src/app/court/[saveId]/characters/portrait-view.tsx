"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  PORTRAIT_ASPECT_CSS,
  buildPortraitLibrary,
  placeholderText,
  type PortraitRow,
} from "@/lib/portrait/core";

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
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const load = useCallback(async (): Promise<void> => {
    if (!characterKey) {
      setState({ current: null, all: [] });
      return;
    }
    setLoading(true);
    try {
      const res = await fetch(
        `/api/saves/${saveId}/portraits?character=${encodeURIComponent(characterKey)}`,
        { cache: "no-store" },
      );
      const body = (await res.json()) as PortraitLibraryResponse;
      if (!alive.current) return;
      if (!body.ok || !body.data) {
        setError("读取形象失败");
        setState({ current: null, all: [] });
        return;
      }
      setError(null);
      setState(body.data.library);
    } catch (e) {
      if (!alive.current) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (alive.current) setLoading(false);
    }
  }, [saveId, characterKey, version]);

  useEffect(() => {
    void load();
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
  className = "",
}: {
  saveId: string;
  portrait: PortraitRow | null;
  name: string;
  crop?: "full" | "bust";
  className?: string;
}) {
  const [broken, setBroken] = useState(false);
  // 换图时重置失败标记（否则上一张坏了以后，新图也一律显示占位）
  const currentId = portrait?.id ?? null;
  useEffect(() => {
    setBroken(false);
  }, [currentId]);

  const style = useMemo(() => ({ aspectRatio: PORTRAIT_ASPECT_CSS }), []);

  if (!portrait || broken) {
    return (
      <div
        style={style}
        aria-label={`${name}（暂无立绘，显示姓名占位）`}
        role="img"
        className={`flex items-center justify-center border border-[var(--color-gold)]/30 bg-[var(--color-paper)] text-[var(--color-ink-soft)] ${className}`}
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
      className={`border border-[var(--color-gold)]/30 bg-[var(--color-paper)] object-cover ${crop === "bust" ? "object-top" : "object-center"} ${className}`}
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
}: {
  saveId: string;
  portrait: PortraitRow | null;
  name: string;
  crop?: "full" | "bust";
  onChat: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onChat}
      aria-label={`与${name}对话`}
      className={`block w-full cursor-pointer text-left transition-opacity hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-gold)] ${className}`}
    >
      <PortraitImage saveId={saveId} portrait={portrait} name={name} crop={crop} />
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
