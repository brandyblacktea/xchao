"use client";

import { useMemo, useState } from "react";

import {
  FAC_CN,
  filterUnits,
  memberNames,
  primaryPost,
  type MemberView,
  type OrgUnit,
  type OrgView,
} from "@/lib/org/view";

/**
 * 角色页左栏 + 主区（SPEC §4.12、P1a 骨架）。
 *
 * 本期只做**只读浏览**：部门可折叠/搜索、点成员看任职与在职状态。
 * 立绘、单聊、会议在 P2；拟旨流转在 P3。
 *
 * 三条界面纪律（照实施计划）：
 * 1. 部门按 `org` 分组，**不按派系猜部门**（户部与兵部同属 neige，但是不同部门）。
 * 2. 旧档字段不全时如实提示，**不编归属**。
 * 3. 兼任者在多个部门出现，但只有一个身份——点击进入的是**同一人物**。
 */
export function CharactersView({ view }: { view: OrgView }) {
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);

  const units = useMemo(() => filterUnits(view, query), [view, query]);
  const filtered = query.trim().length > 0;

  const member = selected ? primaryPost(view, selected) : undefined;
  /** 该人的全部任职（兼任时多条） */
  const allPosts = selected ? view.members.get(selected) ?? [] : [];

  function toggle(name: string): void {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,17rem)_minmax(0,1fr)]">
      {/* 左栏：部门与成员 */}
      <aside aria-label="部门与成员">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索部门 / 人物…"
          className="w-full border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-2 py-1.5 text-sm outline-none focus:border-[var(--color-gold)]"
        />

        {view.sparse && (
          <p className="mt-2 border-l-2 border-[var(--color-gold)] pl-2 text-xs text-[var(--color-ink-soft)]">
            该存档没有名册（旧档）：部门归属待配置，此处只读展示，不做推断。
          </p>
        )}

        <ul className="mt-3 space-y-2">
          {units.map((u) => (
            <li key={u.name}>
              <DepartmentGroup
                unit={u}
                collapsed={!filtered && collapsed.has(u.name)}
                onToggle={() => toggle(u.name)}
                selected={selected}
                onSelect={setSelected}
                view={view}
              />
            </li>
          ))}
          {units.length === 0 && (
            <li className="py-3 text-sm text-[var(--color-ink-soft)]">没有匹配的部门或人物。</li>
          )}
        </ul>
      </aside>

      {/* 主区：所选角色 */}
      <section aria-label="角色详情">
        {!member ? (
          <p className="text-sm text-[var(--color-ink-soft)]">
            从左侧选一个人。立绘与对话在 P2 接入；本页现在显示任职与在职状态。
          </p>
        ) : (
          <MemberCard view={view} member={member} allPosts={allPosts} />
        )}
      </section>
    </div>
  );
}

function DepartmentGroup({
  unit,
  collapsed,
  onToggle,
  selected,
  onSelect,
  view,
}: {
  unit: OrgUnit;
  collapsed: boolean;
  onToggle: () => void;
  selected: string | null;
  onSelect: (name: string) => void;
  view: OrgView;
}) {
  const names = memberNames(unit);
  return (
    <div className="border border-[var(--color-gold)]/25">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={!collapsed}
        className="flex w-full items-baseline justify-between gap-2 px-2 py-1.5 text-left text-sm hover:text-[var(--color-gold)]"
      >
        <span>
          {collapsed ? "▸" : "▾"} {unit.name}
        </span>
        <span className="text-xs text-[var(--color-ink-soft)]">
          {unit.headcount} 人
          {unit.factions.length > 0 && ` · ${unit.factions.map((f) => FAC_CN[f] ?? f).join("/")}`}
        </span>
      </button>

      {!collapsed && (
        <ul className="border-t border-[var(--color-gold)]/20 pb-1">
          {names.map((name) => {
            const m = primaryPost(view, name);
            if (!m) return null;
            return (
              <li key={name}>
                <button
                  type="button"
                  onClick={() => onSelect(name)}
                  className={`flex w-full items-baseline justify-between gap-2 px-3 py-1 text-left text-sm ${
                    selected === name
                      ? "bg-[var(--color-gold)]/10 text-[var(--color-gold)]"
                      : "hover:text-[var(--color-gold)]"
                  }`}
                >
                  <span className={m.gone ? "line-through opacity-60" : ""}>
                    {name}
                    {m.gone && <span className="ml-1 text-xs">（已去职）</span>}
                  </span>
                  <span className="text-xs text-[var(--color-ink-soft)]">{m.post}</span>
                </button>
              </li>
            );
          })}
          {names.length === 0 && (
            <li className="px-3 py-2 text-xs text-[var(--color-ink-soft)]">空部门（无在任者）</li>
          )}
        </ul>
      )}
    </div>
  );
}

function MemberCard({
  view,
  member,
  allPosts,
}: {
  view: OrgView;
  member: MemberView;
  allPosts: MemberView[];
}) {
  const orgs = [...new Set(allPosts.map((p) => p.org))];

  return (
    <div>
      <h2 className="text-xl font-semibold tracking-[0.1em]">{member.name}</h2>
      <p className="mt-1 text-sm text-[var(--color-ink-soft)]">
        {member.fac ? `${FAC_CN[member.fac] ?? member.fac} · ` : ""}
        {orgs.join("／")}
        {member.gone && <span className="ml-2 text-[var(--color-cinnabar)]">已去职</span>}
      </p>

      <h3 className="mt-5 text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">任职</h3>
      <ul className="mt-2 divide-y divide-[var(--color-gold)]/20 border-y border-[var(--color-gold)]/20">
        {allPosts.map((p, i) => (
          <li key={`${p.org}-${p.post}-${i}`} className="flex flex-wrap items-baseline justify-between gap-2 py-2 text-sm">
            <span>
              {p.post}
              {allPosts.length > 1 && i === 0 && (
                <span className="ml-2 text-xs text-[var(--color-gold)]">主任职</span>
              )}
            </span>
            <span className="text-xs text-[var(--color-ink-soft)]">
              {p.org} · 分管 {p.fen}
              {/* 旧档没有 since：如实显示「未知」，不伪造成第 0 回合 */}
              {p.since === undefined ? " · 任职起：未知" : ` · 起于第 ${p.since} 回合`}
            </span>
          </li>
        ))}
      </ul>

      <h3 className="mt-5 text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">可办事项</h3>
      <p className="mt-2 border-l-2 border-[var(--color-gold)]/50 pl-3 text-sm text-[var(--color-ink-soft)]">
        待 P1b 接入职权数据后显示。现在还不能据此拦任何操作——
        <span className="text-[var(--color-ink)]">展示可办 ≠ 已能拦</span>。
      </p>

      <h3 className="mt-5 text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">形象与对话</h3>
      <p className="mt-2 text-sm text-[var(--color-ink-soft)]">
        P2 接入立绘（多形象、情景切换）与单聊；会议也在其后。
      </p>
    </div>
  );
}
