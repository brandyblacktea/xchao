"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  FAC_CN, departmentUnits, filterUnits, memberNames, membersOf, unitKey,
  type MemberView, type OrgUnit, type OrgView,
} from "@/lib/org/view";

import type { CharacterAuthority } from "@/lib/org/authority";
import { ChatPanel } from "./chat-panel";
import { MeetingCreatePanel } from "./meeting-create";
import { MeetingPanel } from "./meeting-panel";
import type { MeetingData, MeetingOption } from "./meeting-types";
import { ROLE_GROUPS, isRoleGroup, roleGroup, type RoleGroup } from "@/lib/org/groups";

/** 组织浏览、单聊与会议；选中岗位携带部门上下文，同人所有任职仍关联同一详情。 */
export function CharactersView({ view, initialGroup = "", saveId }: { view: OrgView; initialGroup?: string; saveId: string }) {
  const [category, setCategory] = useState<RoleGroup>(isRoleGroup(initialGroup) ? initialGroup : "全部");
  const [query, setQuery] = useState(isRoleGroup(initialGroup) ? "" : initialGroup);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [selected, setSelected] = useState<{ name: string; group: string } | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [meetingId, setMeetingId] = useState<string | null>(null);
  const [creatingMeeting, setCreatingMeeting] = useState(false);
  const [meetings, setMeetings] = useState<MeetingData[]>([]);
  const [meetingListError, setMeetingListError] = useState<string | null>(null);
  const departments = useMemo(() => departmentUnits(view), [view]);
  const meetingOptions = useMemo(() => buildMeetingOptions(view), [view]);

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
        <ul className="mt-3 space-y-2">
          {units.map((unit) => (
            <li key={unitKey(unit)}>
              <DepartmentGroup unit={unit} collapsed={!query.trim() && collapsed.has(unitKey(unit))}
                onToggle={() => toggle(unitKey(unit))} selected={selected} view={view}
                onSelect={(name) => chooseMember(name, unitKey(unit))} />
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
            onChanged={() => void refreshMeetings()} />
        ) : member ? <>
          <MemberCard member={member} allPosts={allPosts} authority={view.authorities?.get(member.name)} unitNames={new Map(view.units.flatMap((u) => u.id ? [[u.id, u.name] as const] : []))} />
          <ChatPanel saveId={saveId} characterId={member.characterId} name={member.name} post={member.post} />
        </> : (
          <p className="text-sm text-[var(--color-ink-soft)]">请选择一位角色开始单聊，或在左栏召开会议。</p>
        )}
      </section>
    </div>
    </div>
  );
}

function DepartmentGroup({ unit, collapsed, onToggle, selected, onSelect, view }: {
  unit: OrgUnit; collapsed: boolean; onToggle: () => void;
  selected: { name: string; group: string } | null; onSelect: (name: string) => void; view: OrgView;
}) {
  const posts = membersOf(unit, view.members);
  const names = memberNames(unit);
  return (
    <div className="border border-[var(--color-gold)]/25">
      <button type="button" onClick={onToggle} aria-expanded={!collapsed}
        className="flex w-full items-baseline justify-between gap-2 px-2 py-1.5 text-left text-sm hover:text-[var(--color-gold)]">
        <span>{collapsed ? "▸" : "▾"} {unit.name}</span>
        <span className="text-xs text-[var(--color-ink-soft)]">{roleGroup(unit) !== "其他" && roleGroup(unit) !== unit.name ? `${roleGroup(unit)} · ` : ""}{unit.headcount} 人在任</span>
      </button>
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

function MemberCard({ member, allPosts, authority, unitNames }: { member: MemberView; allPosts: MemberView[]; authority?: CharacterAuthority; unitNames: Map<string, string> }) {
  return <div>
    <h2 className="text-xl font-semibold tracking-[0.1em]">{member.name}</h2>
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
    <h3 className="mt-5 text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">单聊</h3>
    <p className="mt-2 text-sm text-[var(--color-ink-soft)]">同一人物兼任多个部门仍进入同一个会话；立绘与会议在后续阶段开放。</p>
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
