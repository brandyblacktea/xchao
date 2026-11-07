"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  FAC_CN, departmentUnits, filterUnits, memberNames, membersOf, unitKey,
  type MemberView, type OrgUnit, type OrgView,
} from "@/lib/org/view";

import type { CharacterAuthority } from "@/lib/org/authority";
import {
  applyDepartmentOrder,
  departmentGroupKey,
  mergeDepartmentOrder,
  moveDepartment,
  moveDepartmentTo,
  type DepartmentOrders,
} from "@/lib/org/order";
import { ChatDialog } from "./chat-panel";
import { MeetingCreatePanel } from "./meeting-create";
import { MeetingPanel } from "./meeting-panel";
import type { OralDecreeRosterItem } from "./oral-decree-panel";
import type { MeetingData, MeetingOption } from "./meeting-types";
import { ROLE_GROUPS, isRoleGroup, roleGroup, type RoleGroup } from "@/lib/org/groups";
import { ClickablePortrait, usePortraitLibrary } from "./portrait-view";
import { PortraitManager } from "./portrait-manager";
import { PersonaEditor } from "./persona-editor";

/** 组织浏览、单聊与会议；选中岗位携带部门上下文，同人所有任职仍关联同一详情。 */
export function CharactersView({ view, initialGroup = "", saveId }: { view: OrgView; initialGroup?: string; saveId: string }) {
  const [category, setCategory] = useState<RoleGroup>(isRoleGroup(initialGroup) ? initialGroup : "全部");
  const [query, setQuery] = useState(isRoleGroup(initialGroup) ? "" : initialGroup);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [selected, setSelected] = useState<{ name: string; group: string } | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  /** 悬浮私聊窗口的目标人物；null 表示未打开。 */
  const [chatTarget, setChatTarget] = useState<{ name: string; characterId?: string; post?: string } | null>(null);
  /**
   * 立绘版本：形象管理里切换/上传后自增，让**人物详情的大立绘**也重新取。
   * 不加这个状态时，切换后大图要刷新页面才变——页面验收抓到过。
   */
  const [portraitVersion, setPortraitVersion] = useState(0);
  const [meetingId, setMeetingId] = useState<string | null>(null);
  const [creatingMeeting, setCreatingMeeting] = useState(false);
  const [meetings, setMeetings] = useState<MeetingData[]>([]);
  const [meetingListError, setMeetingListError] = useState<string | null>(null);
  const [orders, setOrders] = useState<DepartmentOrders>({});
  const [orderVersions, setOrderVersions] = useState<Record<string, number>>({});
  const [orderSaving, setOrderSaving] = useState<string | null>(null);
  const [orderError, setOrderError] = useState<string | null>(null);
  const [dragged, setDragged] = useState<OrgUnit | null>(null);
  const departments = useMemo(() => applyDepartmentOrder(departmentUnits(view), orders), [view, orders]);
  const meetingOptions = useMemo(() => buildMeetingOptions(view), [view]);
  const roster = useMemo<OralDecreeRosterItem[]>(() => {
    const list: OralDecreeRosterItem[] = [];
    const seen = new Set<string>();
    for (const [name, rows] of view.members) {
      for (const row of rows) {
        if (row.gone) continue;
        if (!seen.has(name)) {
          seen.add(name);
          list.push({ name, post: row.post });
        }
      }
    }
    return list.sort((a, b) => (a.post || "").localeCompare(b.post || "", "zh") || a.name.localeCompare(b.name, "zh"));
  }, [view]);

  const refreshMeetings = useCallback(async () => {
    try {
      const response = await fetch(`/api/saves/${saveId}/meetings`);
      const body = (await response.json()) as { ok: boolean; data?: MeetingData[]; error?: string };
      if (!body.ok || !body.data) {
        setMeetingListError(body.error ?? "读取会议历史失败");
        return;
      }
      setMeetings(body.data);
      setMeetingListError(null);
    } catch (error) {
      setMeetingListError(error instanceof Error ? error.message : String(error));
    }
  }, [saveId]);

  useEffect(() => {
    void refreshMeetings();
  }, [refreshMeetings]);

  const refreshOrders = useCallback(async () => {
    try {
      const response = await fetch(`/api/saves/${saveId}/department-order`);
      const body = (await response.json()) as {
        ok: boolean;
        data?: { orders?: { parentKey: string; departmentIds: string[]; version: number }[] };
        error?: string;
      };
      if (!body.ok || !body.data) {
        setOrderError(body.error ?? "读取部门顺序失败");
        return;
      }
      const nextOrders: DepartmentOrders = {};
      const nextVersions: Record<string, number> = {};
      for (const row of body.data.orders ?? []) {
        nextOrders[row.parentKey] = row.departmentIds;
        nextVersions[row.parentKey] = row.version;
      }
      setOrders(nextOrders);
      setOrderVersions(nextVersions);
      setOrderError(null);
    } catch (error) {
      setOrderError(error instanceof Error ? error.message : String(error));
    }
  }, [saveId]);

  useEffect(() => {
    void refreshOrders();
  }, [refreshOrders]);

  const moveBounds = useMemo(() => {
    const bounds = new Map<string, { canUp: boolean; canDown: boolean }>();
    const groups = new Map<string, OrgUnit[]>();
    for (const unit of departments) {
      const key = departmentGroupKey(unit);
      const list = groups.get(key) ?? [];
      list.push(unit);
      groups.set(key, list);
    }
    for (const [key, group] of groups) {
      const merged = mergeDepartmentOrder(group.map(unitKey), orders[key] ?? []);
      merged.forEach((id, index) => {
        bounds.set(id, { canUp: index > 0, canDown: index < merged.length - 1 });
      });
    }
    return bounds;
  }, [departments, orders]);

  async function persistOrder(parentKey: string, departmentIds: string[]): Promise<void> {
    const expectedVersion = orderVersions[parentKey] ?? 0;
    setOrders((prev) => ({ ...prev, [parentKey]: departmentIds }));
    setOrderSaving(parentKey);
    setOrderError(null);
    try {
      const response = await fetch(`/api/saves/${saveId}/department-order`, {
        method: "PUT",
        headers: { "content-type": "application/json", "idempotency-key": newOrderKey() },
        body: JSON.stringify({ parentKey, departmentIds, expectedVersion }),
      });
      const body = (await response.json()) as {
        ok: boolean;
        data?: { parentKey: string; departmentIds: string[]; version: number };
        error?: string;
      };
      if (!body.ok || !body.data) {
        const message = body.error ?? "保存部门顺序失败";
        await refreshOrders();
        setOrderError(message);
        return;
      }
      setOrders((prev) => ({ ...prev, [body.data!.parentKey]: body.data!.departmentIds }));
      setOrderVersions((prev) => ({ ...prev, [body.data!.parentKey]: body.data!.version }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await refreshOrders();
      setOrderError(message);
    } finally {
      setOrderSaving(null);
    }
  }

  async function moveUnit(unit: OrgUnit, delta: -1 | 1): Promise<void> {
    if (orderSaving) return;
    const moved = moveDepartment(departments, orders, unit, delta);
    if (!moved) return;
    await persistOrder(moved.parentKey, moved.order);
  }

  async function dropUnit(source: OrgUnit, target: OrgUnit): Promise<void> {
    if (orderSaving) return;
    if (departmentGroupKey(source) !== departmentGroupKey(target)) {
      setOrderError("只能在同一个上级组织内调整部门顺序");
      return;
    }
    const moved = moveDepartmentTo(departments, orders, source, target);
    if (!moved) return;
    await persistOrder(moved.parentKey, moved.order);
  }
  const units = useMemo(() => filterUnits({ ...view,
    units: departments.filter((unit) => category === "全部" || roleGroup(unit) === category),
  }, query), [view, departments, category, query]);
  const allPosts = selected ? view.members.get(selected.name) ?? [] : [];
  const context = departments.find((u) => unitKey(u) === selected?.group);
  const member = context ? membersOf(context, view.members).find((m) => m.name === selected?.name) : allPosts[0];

  function chooseCategory(next: RoleGroup): void {
    setCategory(next);
    setQuery("");
    const current = selected && departments.find((unit) =>
      (next === "全部" || roleGroup(unit) === next) && memberNames(unit).includes(selected.name));
    setSelected(current && selected ? { name: selected.name, group: unitKey(current) } : null);
    setMeetingId(null);
    setCreatingMeeting(false);
    setSidebarOpen(true);
  }

  function chooseMember(name: string, group: string): void {
    setSelected({ name, group });
    setMeetingId(null);
    setCreatingMeeting(false);
    setSidebarOpen(false);
  }

  function chooseMeeting(id: string): void {
    setMeetingId(id);
    setSelected(null);
    setCreatingMeeting(false);
    setSidebarOpen(false);
  }

  function openMeetingCreate(): void {
    setCreatingMeeting(true);
    setMeetingId(null);
    setSelected(null);
    setSidebarOpen(false);
  }

  function toggle(key: string): void {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }

  return (
    <div className="min-w-0">
      <nav aria-label="角色分组" className="mb-5 flex flex-wrap gap-2 text-sm">
        {ROLE_GROUPS.map((group) => <button key={group} type="button"
          aria-pressed={category === group} onClick={() => chooseCategory(group)}
          className={`border px-3 py-1.5 ${category === group ? "border-[var(--color-gold)] bg-[var(--color-gold)]/10 text-[var(--color-gold)]" : "border-[var(--color-gold)]/25 text-[var(--color-ink-soft)] hover:text-[var(--color-gold)]"}`}>
          {group}
        </button>)}
      </nav>
    <div className="grid min-w-0 gap-6 [overflow-wrap:anywhere] lg:grid-cols-[minmax(0,17rem)_minmax(0,1fr)]">
      <button type="button" aria-controls="character-sidebar" aria-expanded={sidebarOpen}
        onClick={() => setSidebarOpen((open) => !open)}
        className="border border-[var(--color-gold)]/40 px-3 py-2 text-left text-sm lg:hidden">
        {sidebarOpen ? "收起部门与成员" : "选择部门与成员"}
      </button>
      <aside id="character-sidebar" aria-label="部门与成员" className={sidebarOpen ? "min-w-0" : "hidden min-w-0 lg:block"}>
        <input aria-label="搜索部门或人物" value={query} onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索部门 / 人物…"
          className="w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1.5 text-sm outline-none focus:border-[var(--color-gold)]" />
        {view.source === "constant" && (
          <p className="mt-2 border-l-2 border-[var(--color-gold)] pl-2 text-xs text-[var(--color-ink-soft)]">
            按引擎预设只读展示；未记载的任职起点显示为未知。
          </p>
        )}
        {orderSaving && <p className="mt-2 text-xs text-[var(--color-ink-soft)]">正在保存部门顺序…</p>}
        {orderError && <p className="mt-2 border-l-2 border-[var(--color-cinnabar)] pl-2 text-xs text-[var(--color-cinnabar)]">{orderError}</p>}
        <ul className="mt-3 space-y-2">
          {units.map((unit) => (
            <li key={unitKey(unit)}>
              <DepartmentGroup unit={unit} collapsed={!query.trim() && collapsed.has(unitKey(unit))}
                onToggle={() => toggle(unitKey(unit))} selected={selected} view={view}
                onSelect={(name) => chooseMember(name, unitKey(unit))}
                bounds={moveBounds.get(unitKey(unit)) ?? { canUp: false, canDown: false }}
                sorting={orderSaving !== null}
                onMove={(delta) => void moveUnit(unit, delta)}
                onDragStart={() => setDragged(unit)}
                onDrop={() => { if (dragged) void dropUnit(dragged, unit); setDragged(null); }}
                onDragEnd={() => setDragged(null)} />
            </li>
          ))}
          {units.length === 0 && <li className="py-3 text-sm text-[var(--color-ink-soft)]">没有匹配的部门或人物。</li>}
        </ul>
        <div className="mt-5 border-t border-[var(--color-gold)]/25 pt-3">
          <button type="button" onClick={openMeetingCreate}
            className="w-full border border-[var(--color-gold)] px-3 py-1.5 text-sm hover:bg-[var(--color-gold)]/10">
            召开会议
          </button>
          <h3 className="mt-4 text-xs font-medium tracking-widest text-[var(--color-ink-soft)]">会议历史</h3>
          {meetingListError && <p className="mt-1 text-xs text-[var(--color-cinnabar)]">{meetingListError}</p>}
          {meetings.length === 0 ? (
            <p className="mt-2 text-xs text-[var(--color-ink-soft)]">尚无会议。</p>
          ) : (
            <ul className="mt-2 space-y-1">
              {meetings.map((meeting) => (
                <li key={meeting.meeting.id}>
                  <button type="button" onClick={() => chooseMeeting(meeting.meeting.id)}
                    aria-pressed={meetingId === meeting.meeting.id}
                    className={`w-full px-2 py-1 text-left text-sm ${meetingId === meeting.meeting.id ? "bg-[var(--color-gold)]/10 text-[var(--color-gold)]" : "hover:text-[var(--color-gold)]"}`}>
                    <span className="block truncate">{meeting.meeting.title}</span>
                    <span className="block text-xs text-[var(--color-ink-soft)]">
                      {MEETING_STATUS_CN[meeting.meeting.status] ?? meeting.meeting.status} · 参会 {meeting.participants.length} · 第 {meeting.currentRound?.roundNo ?? 0} 轮
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </aside>
      <section aria-label="角色详情" className="min-w-0">
        {creatingMeeting ? (
          <MeetingCreatePanel saveId={saveId} options={meetingOptions}
            onCreated={(created) => {
              setCreatingMeeting(false);
              setMeetingId(created.meeting.id);
              setMeetings((prev) => [...prev.filter((m) => m.meeting.id !== created.meeting.id), created]);
            }}
            onCancel={() => setCreatingMeeting(false)} />
        ) : meetingId ? (
          <MeetingPanel key={meetingId} saveId={saveId} meetingId={meetingId}
            onChanged={() => void refreshMeetings()} roster={roster} />
        ) : member ? <>
          <MemberCard key={member.characterId ?? member.name} saveId={saveId} member={member} allPosts={allPosts} portraitVersion={portraitVersion}
            onPortraitChanged={() => setPortraitVersion((v) => v + 1)}
            onOpenChat={() => setChatTarget({ name: member.name, characterId: member.characterId, post: member.post })}
            authority={view.authorities?.get(member.name)} unitNames={new Map(view.units.flatMap((u) => u.id ? [[u.id, u.name] as const] : []))} />
          <PortraitManager saveId={saveId} characterKey={member.characterId ?? member.name} name={member.name}
            version={portraitVersion} onChanged={() => setPortraitVersion((v) => v + 1)} />
        </> : (
          <p className="text-sm text-[var(--color-ink-soft)]">请选择一位角色查看详情（点立绘或「召见」打开悬浮私聊窗口），或在左栏召开会议。</p>
        )}
      </section>
    </div>
    {chatTarget && (
      <ChatDialog
        saveId={saveId}
        characterId={chatTarget.characterId}
        name={chatTarget.name}
        post={chatTarget.post}
        onClose={() => setChatTarget(null)}
        roster={roster}
      />
    )}
    </div>
  );
}

function DepartmentGroup({
  unit, collapsed, onToggle, selected, onSelect, view, bounds, sorting,
  onMove, onDragStart, onDrop, onDragEnd,
}: {
  unit: OrgUnit; collapsed: boolean; onToggle: () => void;
  selected: { name: string; group: string } | null; onSelect: (name: string) => void; view: OrgView;
  bounds: { canUp: boolean; canDown: boolean };
  sorting: boolean;
  onMove: (delta: -1 | 1) => void;
  onDragStart: () => void;
  onDrop: () => void;
  onDragEnd: () => void;
}) {
  const posts = membersOf(unit, view.members);
  const names = memberNames(unit);
  return (
    <div className="border border-[var(--color-gold)]/25"
      draggable={!sorting}
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", unitKey(unit));
        onDragStart();
      }}
      onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = "move"; }}
      onDrop={(event) => { event.preventDefault(); onDrop(); }}
      onDragEnd={onDragEnd}>
      <div className="flex items-baseline justify-between gap-2 px-2 py-1.5 text-sm">
        <button type="button" onClick={onToggle} aria-expanded={!collapsed}
          className="flex min-w-0 flex-1 items-baseline justify-between gap-2 text-left hover:text-[var(--color-gold)]">
          <span className="truncate">{collapsed ? "▸" : "▾"} {unit.name}</span>
          <span className="shrink-0 text-xs text-[var(--color-ink-soft)]">{roleGroup(unit) !== "其他" && roleGroup(unit) !== unit.name ? `${roleGroup(unit)} · ` : ""}{unit.headcount} 人在任</span>
        </button>
        <span className="flex shrink-0 items-baseline gap-1" aria-label={`${unit.name}排序`}>
          <span aria-hidden="true" title="拖动调整顺序" className="cursor-grab px-1 text-xs text-[var(--color-ink-soft)]">⠿</span>
          <button type="button" aria-label={`${unit.name}上移`} disabled={sorting || !bounds.canUp}
            onClick={() => onMove(-1)}
            className="border border-[var(--color-gold)]/30 px-1.5 py-0.5 text-xs disabled:opacity-30">↑</button>
          <button type="button" aria-label={`${unit.name}下移`} disabled={sorting || !bounds.canDown}
            onClick={() => onMove(1)}
            className="border border-[var(--color-gold)]/30 px-1.5 py-0.5 text-xs disabled:opacity-30">↓</button>
        </span>
      </div>
      {!collapsed && <ul className="border-t border-[var(--color-gold)]/20 pb-1">
        {names.map((name) => {
          const currentPosts = posts.filter((m) => m.name === name);
          const gone = currentPosts.every((m) => m.gone);
          return <li key={name}>
            <button type="button" onClick={() => onSelect(name)} data-character-id={currentPosts[0]?.characterId}
              aria-pressed={selected?.name === name && selected.group === unitKey(unit)}
              className={`flex w-full items-baseline justify-between gap-2 px-3 py-1 text-left text-sm ${selected?.name === name && selected.group === unitKey(unit) ? "bg-[var(--color-gold)]/10 text-[var(--color-gold)]" : "hover:text-[var(--color-gold)]"}`}>
              <span className={gone ? "line-through opacity-60" : ""}>{name}{gone && "（已去职）"}</span>
              <span className="text-xs text-[var(--color-ink-soft)]">{currentPosts.map((m) => m.post).join("／")}</span>
            </button>
          </li>;
        })}
        {unit.vacant && <li className="px-3 py-2 text-xs text-[var(--color-ink-soft)]">无在任者</li>}
      </ul>}
    </div>
  );
}

/**
 * 人物区（SPEC §3.9 + 2026-10-31 悬浮私聊窗口条文第 9 条）：
 *
 * 桌面「立绘左、人物详情右」；手机「立绘在上、可收起，详情在下」。
 * 原来嵌在右栏的聊天已改为**悬浮私聊窗口**（chat-panel.tsx 的 ChatDialog）：
 * 点立绘或人物详情里的「召见（对话）」都打开同一个窗口、同一份会话与草稿；
 * 左侧部门列表仍用来选人看详情。会议仍在原位置（条文第 9 条末）。
 *
 * 图片保持 2:3 不拉伸（比例仍只从 `PORTRAIT_ASPECT_CSS` 来）。
 */
function MemberCard({
  saveId, member, allPosts, authority, unitNames, portraitVersion, onPortraitChanged, onOpenChat,
}: {
  saveId: string;
  member: MemberView;
  allPosts: MemberView[];
  authority?: CharacterAuthority;
  unitNames: Map<string, string>;
  portraitVersion: number;
  onPortraitChanged: () => void;
  onOpenChat: () => void;
}) {
  const { current } = usePortraitLibrary(saveId, member.characterId ?? member.name, portraitVersion);
  void onPortraitChanged;
  /** 手机上立绘是否收起（桌面恒显示，收起按钮只在窄屏出现） */
  const [portraitCollapsed, setPortraitCollapsed] = useState(false);
  const [editingPersona, setEditingPersona] = useState(false);
  return <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,20rem)_minmax(0,1fr)] lg:items-start">
    {/* 立绘栏：点击即打开悬浮私聊窗口（无立绘时占位块仍可点） */}
    <div className={`relative min-w-0 ${portraitCollapsed ? "hidden lg:block" : "block"}`}>
      <div className="flex flex-col gap-1">
        <div className="relative flex items-start justify-center">
          <ClickablePortrait
            saveId={saveId}
            portrait={current}
            name={member.name}
            crop="full"
            onChat={onOpenChat}
          />
          <button type="button" onClick={() => setPortraitCollapsed(true)}
            aria-expanded={!portraitCollapsed}
            className="absolute right-0 top-0 border border-[var(--color-gold)]/40 bg-[var(--color-paper)] px-1.5 py-0.5 text-[10px] text-[var(--color-ink-soft)] lg:hidden">
            收起立绘
          </button>
        </div>
        <p className="text-center text-[10px] text-[var(--color-ink-soft)] lg:hidden">
          {current ? `${current.outfit} · ${current.expression} · ${current.state}` : "暂无立绘，显示姓名占位"}
        </p>
      </div>
    </div>

    {/* 人物详情：原右栏聊天改到这里 */}
    <div className="min-w-0">
      {portraitCollapsed && (
        <button type="button" onClick={() => setPortraitCollapsed(false)}
          className="mb-2 text-xs text-[var(--color-gold)] underline lg:hidden">
          展开立绘
        </button>
      )}
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-xl font-semibold tracking-[0.1em]">{member.name}</h2>
        <button type="button" onClick={onOpenChat} data-testid="open-chat"
          className="border border-[var(--color-gold)] px-3 py-1.5 text-sm hover:bg-[var(--color-gold)]/10">
          召见（对话）
        </button>
      </div>
      <button type="button" aria-expanded={editingPersona}
        onClick={() => setEditingPersona((open) => !open)}
        className="mt-3 border border-[var(--color-gold)]/40 px-3 py-1.5 text-sm hover:border-[var(--color-gold)]">
        {editingPersona ? "收起人设编辑" : "编辑人设"}
      </button>
      {editingPersona && <div className="mt-3">
        <PersonaEditor saveId={saveId} characterId={member.characterId ?? member.name} />
      </div>}
      <p className="mt-1 text-sm text-[var(--color-ink-soft)]">
        {member.fac ? `派系：${Object.hasOwn(FAC_CN, member.fac) ? FAC_CN[member.fac] : member.fac} · ` : ""}{roleGroup({ name: member.department, parent: member.org }) === "其他" ? member.org : roleGroup({ name: member.department, parent: member.org })} · {member.post}
        {member.gone && <span className="ml-2 text-[var(--color-cinnabar)]">已去职</span>}
      </p>
      <h3 className="mt-5 text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">任职与身份</h3>
      <ul className="mt-2 divide-y divide-[var(--color-gold)]/20 border-y border-[var(--color-gold)]/20">
        {allPosts.map((post) => <li key={JSON.stringify([post.org, post.department, post.post])}
          className="flex flex-wrap items-baseline justify-between gap-2 py-2 text-sm">
          <span>{post.post}{post.displayOnly && <span className="ml-2 text-xs text-[var(--color-gold)]">预设宫廷身份</span>}</span>
          <span className="text-xs text-[var(--color-ink-soft)]">{post.org} · 分管 {post.fen}
            {post.since === undefined ? " · 任职起：未知" : ` · 起于第 ${post.since} 回合`}</span>
        </li>)}
      </ul>
      <h3 className="mt-5 text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">可办事项</h3>
      {authority ? <div className="mt-2 text-sm text-[var(--color-ink-soft)]">
        <p>组织版本 {authority.orgRevision} · 第 {authority.turn} 回合；事项执行前仍需核验范围、额度和审批。</p>
        <ul className="mt-2 space-y-2">{authority.powers.map((p, i) => <li key={`${p.sourceId}-${p.powerId}-${i}`}>
          {p.actions.join("／")} · 来源 {p.basis || (p.source === "position" ? allPosts.find((post) => post.positionId === p.sourceId)?.post || "岗位常设权力" : "专项授权")} · 组织范围 {p.unitScope.map((id) => id === "*" ? "全部组织" : unitNames.get(id) ?? "待核验组织").join("／")}
          {p.limitAmount !== undefined && ` · 上限 ${p.limitAmount}${p.limitUnit ?? "（单位待核对）"}`}
        </li>)}</ul>
        {[...authority.unconfigured, ...authority.conflicts].map((reason) => <p key={reason}>{reason}</p>)}
        {!authority.powers.length && !authority.unconfigured.length && <p>当前没有已确认可用的授权。</p>}
      </div> : <p className="mt-2 border-l-2 border-[var(--color-gold)]/50 pl-3 text-sm text-[var(--color-ink-soft)]">
        职权与授权清单尚未接入，此页只读展示身份，不授予新的办事权限。
      </p>}
      <h3 className="mt-5 text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">立绘</h3>
      <p className="mt-2 text-sm text-[var(--color-ink-soft)]">
        点击立绘或「召见（对话）」打开悬浮私聊窗口；同一人物兼任多个部门仍进入同一个会话。
        在详情下方可上传、切换与管理形象（比例须为宽:高 = 2:3）。
      </p>
    </div>
  </div>;
}

/** 从只读组织视图抽出「一人一行」的参会人选项，兼任多职合并展示。 */
function buildMeetingOptions(view: OrgView): MeetingOption[] {
  const byKey = new Map<string, MeetingOption>();
  for (const [name, rows] of view.members) {
    for (const row of rows) {
      if (row.gone) continue;
      const key = row.characterId ?? name;
      const option = byKey.get(key) ?? { key, name, posts: [] };
      const label = `${row.org} · ${row.post}`;
      if (!option.posts.includes(label)) option.posts.push(label);
      byKey.set(key, option);
    }
  }
  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name, "zh"));
}

const MEETING_STATUS_CN: Record<string, string> = {
  active: "进行中",
  paused: "已暂停",
  ended: "已结束",
  canceled: "已取消",
  closed: "已关闭",
};

/** 部门顺序写请求的幂等键（16 位十六进制）。 */
function newOrderKey(): string {
  const bytes = new Uint8Array(8);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
