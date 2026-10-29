import { describe, expect, it } from "vitest";

import { deliverEvent, resolveRouteSubject, type RouteConfig } from "@/lib/org/deliver";
import { ORG_SCHEMA_VERSION, emptyOrgExt, type OrgExt } from "@/lib/org/schema";
import { appendInbox, readInbox } from "@/engine-client/dispatch";

/**
 * 真实事件派单（P1b-2 工单 §7、验收 C06）。
 *
 * 两条主线之一（工单 §1）：
 * > **钦天监派单**：组织名为钦天监、岗位名为监正；另一个组织也设监正。
 * > 通过明确组织/岗位引用，将一个真实引擎事件投给指定组织的当前任职者；
 * > **不能用改岗位名、姓名硬编码或跨组织搜索第一人**来通过验收。
 *
 * 所以这里的主力用例是「同名岗位跨组织不串人」，以及出缺/歧义/兼任去重。
 */

const T = 7;

/**
 * 两个组织各有一个「监正」——这就是引擎 `_holder` 会串人的形状。
 * 另外「户部」故意同时是**组织名**和一个**岗位名**，验证两种解析都走对。
 */
function makeExt(): OrgExt {
  return {
    ...emptyOrgExt(),
    schemaVersion: ORG_SCHEMA_VERSION,
    revision: 2,
    units: [
      { id: "u_qtj", name: "钦天监", parentId: null, kind: "custom", status: "active" },
      { id: "u_zh", name: "詹事府", parentId: null, kind: "custom", status: "active" },
      { id: "u_court", name: "朝廷", parentId: null, kind: "court", status: "active" },
      { id: "u_inner", name: "内廷", parentId: null, kind: "inner", status: "active" },
      { id: "u_gone", name: "已撤衙门", parentId: null, kind: "custom", status: "archived" },
    ],
    positions: [
      { id: "p_qtj_head", unitId: "u_qtj", name: "监正", maxHolders: 1, head: true },
      { id: "p_zh_head", unitId: "u_zh", name: "监正", maxHolders: 1, head: true },
      { id: "p_hubu", unitId: "u_court", name: "户部", maxHolders: 1 },
      { id: "p_bingbu", unitId: "u_court", name: "兵部", maxHolders: 1 },
      { id: "p_fe", unitId: "u_inner", name: "贵妃", maxHolders: 1 },
      { id: "p_boss", unitId: "u_inner", name: "总裁", maxHolders: 1 },
      { id: "p_empty", unitId: "u_court", name: "鸿胪寺", maxHolders: 1 },
      { id: "p_gone", unitId: "u_gone", name: "监正", maxHolders: 1 },
    ],
    characters: [
      { id: "c_yuan", engineName: "袁守拙", status: "active" },
      { id: "c_shao", engineName: "邵元节", status: "active" },
      { id: "c_gu", engineName: "顾惜珠", status: "active" },
      { id: "c_qin", engineName: "秦惊鸿", status: "active" },
      { id: "c_su", engineName: "苏婉诗", status: "active" },
      { id: "c_wei", engineName: "魏芷凝", status: "active" },
      { id: "c_left", engineName: "旧人", status: "departed" },
    ],
    appointments: [
      // 两个「监正」各有人、名字不同、岗位同名——串人的典型现场
      { id: "a_yuan", characterId: "c_yuan", positionId: "p_qtj_head", startTurn: 0, primary: true, source: "seed", status: "active" },
      { id: "a_shao", characterId: "c_shao", positionId: "p_zh_head", startTurn: 0, primary: true, source: "seed", status: "active" },
      { id: "a_gu", characterId: "c_gu", positionId: "p_hubu", startTurn: 0, primary: true, source: "seed", status: "active" },
      { id: "a_qin", characterId: "c_qin", positionId: "p_bingbu", startTurn: 0, primary: true, source: "seed", status: "active" },
      // 苏婉诗兼任两职（派单去重）
      { id: "a_su_fe", characterId: "c_su", positionId: "p_fe", startTurn: 0, primary: true, source: "manual", status: "active" },
      { id: "a_su_boss", characterId: "c_su", positionId: "p_boss", startTurn: 0, primary: false, source: "manual", status: "active" },
      // 已去职人物的残留任职：不该接单
      { id: "a_left", characterId: "c_left", positionId: "p_empty", startTurn: 0, primary: true, source: "seed", status: "active" },
    ],
    powers: [], grants: [], restrictions: [], requirements: [], flowRoles: [], legacyBindings: [],
  };
}

describe("按组织解析（工单 §7：组织 ID → 岗位 ID → 当前有效任职者）", () => {
  it("组织名唯一且标了首长岗 → 投给该组织的首长", () => {
    const r = resolveRouteSubject(makeExt(), "钦天监", T, null);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.engineName).toBe("袁守拙");
      expect(r.unitId).toBe("u_qtj");
      expect(r.positionId).toBe("p_qtj_head");
      expect(r.via).toContain("组织首长岗");
    }
  });

  it("同名岗位跨组织：只给岗位名 → 歧义，绝不取第一个", () => {
    const r = resolveRouteSubject(makeExt(), "监正", T, null);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("ambiguous");
      expect(r.message).toContain("钦天监");
      expect(r.message).toContain("詹事府");
    }
  });

  it("岗位名唯一时直接解析，并记下是哪个组织的哪个岗位", () => {
    const r = resolveRouteSubject(makeExt(), "户部", T, null);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.engineName).toBe("顾惜珠");
      expect(r.unitId).toBe("u_court");
      expect(r.positionId).toBe("p_hubu");
      expect(r.via).toContain("岗位");
    }
  });

  it("已撤编组织的岗位不参与解析（防撤编后仍派单）", () => {
    const ext = makeExt();
    // 「已撤衙门」也有监正，但组织 archived → 只剩两个 active 的，仍是歧义
    const r = resolveRouteSubject(ext, "监正", T, null);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).not.toContain("已撤衙门");
  });

  it("出缺明确报 vacant，不退回司礼监冒充有人办", () => {
    const ext = makeExt();
    // 把钦天监监正免掉 → 首长岗没人
    ext.appointments = ext.appointments.map((a) => (a.id === "a_yuan" ? { ...a, status: "ended" as const } : a));
    const r = resolveRouteSubject(ext, "钦天监", T, null);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("vacant");
      expect(r.message).toContain("出缺");
    }
  });

  it("组织未标首长岗且有多个岗位 → 不猜", () => {
    const ext = makeExt();
    ext.positions.push({ id: "p_qtj_2", unitId: "u_qtj", name: "副监正", maxHolders: 1 });
    ext.positions = ext.positions.map((p) => (p.id === "p_qtj_head" ? { ...p, head: false } : p));
    const r = resolveRouteSubject(ext, "钦天监", T, null);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("无法确定主办");
  });

  it("@ 类引用：事件没对象就明确拒绝，不猜", () => {
    const r = resolveRouteSubject(makeExt(), "@被劾", T, null);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("vacant");
  });

  it("@ 类引用：事件有对象就按人名解析（不经岗位）", () => {
    const r = resolveRouteSubject(makeExt(), "@被劾", T, "顾惜珠");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.engineName).toBe("顾惜珠");
      expect(r.positionId).toBeNull();
      expect(r.via).toContain("事件对象");
    }
  });

  it("已去职的人即使有残留任职也不接单", () => {
    const ext = makeExt();
    // 把「旧人」的残留任职指到一个有首长的岗位上，验证 departed 判定优先
    ext.appointments = ext.appointments.map((a) => (a.id === "a_left" ? { ...a, positionId: "p_qtj_head" } : a));
    ext.appointments = ext.appointments.filter((a) => a.id !== "a_yuan");
    const r = resolveRouteSubject(ext, "钦天监", T, null);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("vacant");
  });
});

describe("一条事件的收件记录", () => {
  const route: RouteConfig = { lead: "户部", co: ["兵部"], lvl: 1, up: 2, up_co: ["钦天监"], up_by: "zai_up_min" };

  it("主办 + 协办各就各位，记录里留解析路径", () => {
    const out = deliverEvent({
      ext: makeExt(),
      event: { kind: "灾", key: "灾·浙江", text: "浙江水旱蝗灾", prov: "浙江" },
      route,
      turn: T,
      date: "嘉靖元年正月上旬",
      eventOwner: null,
    });
    expect(out.failures).toEqual([]);
    const rec = out.records[0]!;
    expect(rec.to).toBe("顾惜珠");
    expect(rec.co).toEqual(["秦惊鸿"]);
    expect(rec.id).toBe("R7·灾·浙江");
    expect(rec.lvl).toBe(1);
    expect(rec.wake).toBe(true);
    expect(rec.resolved.lead.via).toContain("岗位");
    expect(rec.resolved.lead.appointmentId).toBe("a_gu");
  });

  it("同一人兼任多职：主办与协办是同一个人时只收一次", () => {
    // 苏婉诗同时兼任「贵妃」与「总裁」，两个组织相同但岗位不同；
    // 路由 lead=贵妃、co=总裁 → 只应有一条记录、co 为空。
    const out = deliverEvent({
      ext: makeExt(),
      event: { kind: "灾", key: "灾·浙江", text: "浙江水旱蝗灾" },
      route: { lead: "贵妃", co: ["总裁"], lvl: 1 },
      turn: T,
      date: "测",
      eventOwner: null,
    });
    const rec = out.records[0]!;
    expect(rec.to).toBe("苏婉诗");
    expect(rec.co).toEqual([]); // 不再重复收件
  });

  it("主办解析失败 → 不产生记录，失败原因如实报出", () => {
    const ext = makeExt();
    ext.appointments = ext.appointments.map((a) => (a.id === "a_gu" ? { ...a, status: "ended" as const } : a));
    const out = deliverEvent({
      ext,
      event: { kind: "灾", key: "灾·浙江", text: "浙江水旱蝗灾" },
      route,
      turn: T,
      date: "测",
      eventOwner: null,
    });
    expect(out.records).toEqual([]);
    expect(out.failures[0]!.reason).toBe("vacant");
  });

  it("协办解析失败但主办在 → 照投主办，失败另列", () => {
    const out = deliverEvent({
      ext: makeExt(),
      event: { kind: "灾", key: "灾·浙江", text: "浙江水旱蝗灾" },
      // 协办给一个同名歧义的岗位名（两个组织都有「监正」）
      route: { lead: "户部", co: ["监正"], lvl: 1 },
      turn: T,
      date: "测",
      eventOwner: null,
    });
    expect(out.records).toHaveLength(1);
    expect(out.records[0]!.co).toEqual([]);
    expect(out.failures[0]!.reason).toBe("ambiguous");
  });
});

describe("写进收件箱（与 auto.write_inbox 同形）", () => {
  const dir = () => ({}) as Record<string, Buffer>;

  it("主办/协办/抄送各一行，同 id 不重复写", () => {
    const d = dir();
    const out = deliverEvent({
      ext: makeExt(),
      event: { kind: "灾", key: "灾·浙江", text: "浙江水旱蝗灾" },
      route: { lead: "户部", co: ["兵部"], lvl: 1 },
      turn: T,
      date: "测",
      eventOwner: null,
      cc: ["魏芷凝"],
    });
    appendInbox(d, out.records);
    expect(readInbox(d, "顾惜珠")[0]!["身份"]).toBe("主办");
    expect(readInbox(d, "秦惊鸿")[0]!["身份"]).toBe("协办");
    expect(readInbox(d, "魏芷凝")[0]!["身份"]).toBe("抄送");

    // 重投同一份记录：文件行数不变（引擎的 id 去重口径）
    const before = d["inbox/顾惜珠.jsonl"]!.toString("utf8");
    appendInbox(d, out.records);
    expect(d["inbox/顾惜珠.jsonl"]!.toString("utf8")).toBe(before);
  });

  it("记录里不写内部的解析路径（收件箱格式与引擎一致）", () => {
    const d = dir();
    const out = deliverEvent({
      ext: makeExt(),
      event: { kind: "灾", key: "灾·X", text: "…" },
      route: { lead: "户部", lvl: 0 },
      turn: T,
      date: "测",
      eventOwner: null,
    });
    appendInbox(d, out.records);
    const row = readInbox(d, "顾惜珠")[0]!;
    expect(row["resolved"]).toBeUndefined();
    expect(row["to"]).toBe("顾惜珠");
    expect(row["kind"]).toBe("灾");
  });
});
