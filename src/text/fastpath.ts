/**
 * 本地正则快路径：皇上原话 → argv，不调模型。
 *
 * 移植自 `play.py` 的 `STATUS_RE` / `UNDO_RE` / `RENSHI_RE` / `SHANG_RE` / `XB_RE` /
 * `XB_CHU_RE` / `CONFIRM_RE` / `VETO_RE` / `ZHUZI_RE` 与对应的 `*_argv`。
 * 无 key 时，这条路径 + 手动表单 + 模板旬报要能完整下旨（工单 §1.4）。
 *
 * **与 Python 的分工**：这里只做「原话 → argv」的纯文本活。凡是要读存档才能定的
 * 事（名册里有没有这个人、省名认不认、练成多少乡兵），一律由调用方把**已备好的
 * 存档摘要**传进来，不从 world.json 现推——这样这层可以纯函数对拍。
 */

/** 国势。 */
export const STATUS_RE =
  /^(国势|国势如何|国势何如|如今国势|看看国势|状态|朕欲观国势|.*国势如何.*)$/;
/** 收回成命。 */
export const UNDO_RE = /(撤回|收回成命|收回前旨|朕收回|撤销前旨|作罢前旨)/;
/** 准行。 */
export const CONFIRM_RE = /(准行|准奏|照准|依议|允行|准其|着即施行|准)/;
/** 罢议。 */
export const VETO_RE = /(不准|不允|勿|罢|驳|否|不必|作罢|寝其议)/;

/** 人事：「着林知夏接任户部」「户部由林知夏接任」「罢顾惜珠，着林知夏接任」。 */
export const RENSHI_RE: RegExp[] = [
  /着(?<new>[\u4e00-\u9fff]{2,4}?)(?:接任|接替|接掌|署理)(?<post>[\u4e00-\u9fff·]{2,8}?)(?:之职|一职|事|职)?[。！!]?$/,
  /(?<post>[\u4e00-\u9fff·]{2,8}?)(?:之职|一职)?[，,]?(?:着|命|由)(?<new>[\u4e00-\u9fff]{2,4}?)(?:接任|接替|接掌|署理)[。！!]?$/,
];

/** 赏赐：「赏秦惊鸿五十两」「从内帑赏顾惜珠银三十两」「赏赐宣大将士一万两，出太仓」。 */
export const SHANG_RE =
  /^(?:着|命|令)?(?:(?:以|从|自|动|由)?(?<s1>内帑|太仓)(?:银)?)?[，,]?赏(?:赐|赉|给)?(?<tgt>[\u4e00-\u9fff]{2,8}?)(?:白银|纹银|银)?(?<num>\d+(?:\.\d+)?|[零〇一二三四五六七八九十百千万两]+?)(?<unit>万两|两)(?:银|白银)?(?:[，,]?(?:以|从|自|由|出|动)?(?<s2>内帑|太仓)(?:出|支|拨|银)?)?[。！!]?$/;

const XN = String.raw`(?<num>\d+(?:\.\d+)?万?|[零〇一二三四五六七八九十百千万两]+)(?:人|名)?`;

/** 募乡兵：「募浙江乡兵三万」「招募浙闽乡兵三万人，出内帑」「募浙兵30000人」。 */
export const XB_RE = new RegExp(
  String.raw`^(?:着|命|令)?(?:(?:以|从|自|动|由)?(?<s1>内帑|太仓)(?:银)?[，,]?)?(?:于|在|往)?(?<pv1>[\u4e00-\u9fff]{1,4}?)?(?:招募|召募|募集|募)(?<pv2>[\u4e00-\u9fff]{1,4}?)?(?:乡兵|乡勇|兵)` +
    XN +
    String.raw`(?:[，,]?(?:以|从|自|由|出|动)?(?<s2>内帑|太仓)(?:出|支|拨|银)?)?[。！!]?$`,
);

/** 「以浙江乡兵三万剿倭」。 */
export const XB_CHU_RE = new RegExp(
  String.raw`^(?:着|命|令)?(?<who>[\u4e00-\u9fff]{2,3}?)?(?:以|用|调|发|率|统)(?<pv>[\u4e00-\u9fff]{1,4}?)?乡兵(?:` +
    XN +
    String.raw`)?[，,]?(?:往|赴|去)?(?:剿|征|击|讨|平|御|战)(?:倭寇|倭)(?:[，,]?(?:拨|给|发|支)?(?:行粮|饷银|饷|银)?(?<amt>\d+(?:\.\d+)?|[零〇一二三四五六七八九十百千两]+)万两)?[。！!]?$`,
);

/** 内帑注资总会。 */
export const ZHUZI_RE =
  /内帑.{0,6}(?:注资|拨|出|入).{0,4}总会.{0,4}?(?<amt>[\d.]+|[一二三四五六七八九十百千两零]+)万两|(?:以|从|自)内帑.{0,4}?(?<amt2>[\d.]+|[一二三四五六七八九十百千两零]+)万两.{0,4}(?:注资|注入|拨入|入)总会/;

export type LocalHit = { route: string; argv: string[]; label: string } | null;

/** 调用方备好的存档摘要（只放这条快路径要用到的）。 */
export interface WorldView {
  hasRoster: boolean;
  hasZh: boolean;
  hasXiang: boolean;
  /** 名册：姓名 → 职务 */
  posts: Record<string, string>;
  /** 省名表 */
  provs: string[];
  /** 募乡兵省名别名 */
  provAlias: Record<string, string>;
  /** 赏赐 groups（军镇/京营 → 省） */
  groups: Record<string, string>;
  /** 已去职者 */
  rosterGone: string[];
  /** 有练成乡兵的省 → 人数 */
  xiangReady: Record<string, number>;
  /** 兵部主办者，缺省取名册首人 */
  xiangDefaultActor: string | null;
}

const SHANG_SUFFIX = ["将士", "乡兵", "官兵", "军士", "士卒", "边军", "守军", "诸将", "将校", "军民", "兵", "军", "镇", ""];

/** 人数写法 → 万：三万/3万/30000/三万五千。 */
export function wan(n: string, cn2num: (s: string) => number): number {
  if (/^[\d.]+万?$/.test(n)) return parseFloat(n.replace(/万$/, "")) * (n.endsWith("万") ? 1 : 1e-4);
  return cn2num(n) / 10000;
}

/** 人事旨意 → roster replace 参数；对不上名册职务就返回 null（交回模型）。 */
export function renshiArgv(view: WorldView, edict: string): string[] | null {
  const e = edict.trim().replace(/^(罢|免|革)[\u4e00-\u9fff]{2,4}?[，,]/, "");
  for (const rx of RENSHI_RE) {
    const m = rx.exec(e);
    if (!m?.groups) continue;
    const next = m.groups["new"]!;
    const post = m.groups["post"]!;
    const R = view.posts;
    const old =
      (post in R ? post : null) ??
      Object.keys(R).find((n) => R[n] === post) ??
      Object.keys(R).find((n) => R[n]!.includes(post) || post.includes(R[n]!)) ??
      null;
    if (old && old.trim() === next) return null;
    if (old) return ["roster", "replace", old, next, "--by", "圣旨：" + edict];
    return null;
  }
  return null;
}

/** 赏赐旨意 → act 参数；对象不在名册/不识将士、或句式不合返回 null。 */
export function shangArgv(
  view: WorldView,
  edict: string,
  cn2num: (s: string) => number,
): string[] | null {
  const m = SHANG_RE.exec(edict.replace(/\s/g, ""));
  if (!m?.groups) return null;
  const n = m.groups["num"]!;
  let x = /^[\d.]+$/.test(n) ? parseFloat(n) : cn2num(n);
  if (m.groups["unit"] === "两") x = x / 10000;
  if (!(x > 0)) return null;
  // 对象必须认得出：名册中人，或「军镇前缀 + 将士」这类
  const tgt = m.groups["tgt"]!;
  const known =
    (tgt in view.posts && !view.rosterGone.includes(tgt)) ||
    Object.keys(view.groups)
      .sort((a, b) => b.length - a.length)
      .some((k) => tgt.startsWith(k) && SHANG_SUFFIX.includes(tgt.slice(k.length)));
  if (!known) return null;
  const argv = [
    "act",
    "--type",
    "赏赐",
    "--target",
    tgt,
    "--amount",
    trimNum(x.toFixed(6)),
    "--note",
    edict,
  ];
  const src = m.groups["s1"] ?? m.groups["s2"];
  if (src) argv.push("--src", src);
  return argv;
}

/** 募乡兵旨意 → act 参数；省名不识或句式不合返回 null。 */
export function xbArgv(
  view: WorldView,
  edict: string,
  cn2num: (s: string) => number,
): string[] | null {
  const m = XB_RE.exec(edict.replace(/\s/g, ""));
  if (!m?.groups) return null;
  const raw = (m.groups["pv2"] ?? "").replace(/乡$/, "") || (m.groups["pv1"] ?? "");
  if (!raw) return null;
  const pv = resolveProv(view, raw);
  if (!pv) return null;
  const x = wan(m.groups["num"]!, cn2num);
  if (!(x > 0)) return null;
  const argv = [
    "act",
    "--type",
    "募乡兵",
    "--target",
    pv,
    "--troops",
    trimNum(x.toFixed(4)),
    "--note",
    edict,
  ];
  const src = m.groups["s1"] ?? m.groups["s2"];
  if (src) argv.push("--src", src);
  return argv;
}

/** 「以浙江乡兵三万剿倭」→ 出兵 --from 乡兵:省（不动京营）。 */
export function xbChuArgv(
  view: WorldView,
  edict: string,
  cn2num: (s: string) => number,
): string[] | null {
  const m = XB_CHU_RE.exec(edict.replace(/\s/g, ""));
  if (!m?.groups) return null;
  // Python 判的是 `w.get("xiang")` 是否有值（存档里有 xiang 键即可，哪怕没有单位）。
  // 对等条件：要么存档有 xiang，要么已有练成乡兵——任一成立就往下走。
  if (!view.hasXiang && Object.keys(view.xiangReady).length === 0) return null;
  let pv: string | null = null;
  if (m.groups["pv"]) {
    pv = resolveProv(view, m.groups["pv"]);
    if (!pv) return null;
  } else {
    const have = Object.keys(view.xiangReady).filter((p) => (view.xiangReady[p] ?? 0) > 0);
    if (have.length !== 1) return null;
    pv = have[0]!;
  }
  const n = m.groups["num"] ? wan(m.groups["num"], cn2num) : (view.xiangReady[pv] ?? 0);
  const who = m.groups["who"] && m.groups["who"] in view.posts ? m.groups["who"] : view.xiangDefaultActor;
  const argv = [
    "act",
    "--type",
    "出兵",
    "--target",
    "倭寇",
    "--troops",
    trimNum(n.toFixed(4)),
    "--from",
    "乡兵:" + pv,
    "--actor",
    who ?? "",
    "--note",
    edict,
  ];
  if (m.groups["amt"]) {
    argv.push(
      "--amount",
      /^[\d.]+$/.test(m.groups["amt"]) ? m.groups["amt"] : String(cn2num(m.groups["amt"])),
    );
  }
  return argv;
}

/** 省名（含别名）→ 规范省名；不识返回 null。 */
export function resolveProv(view: WorldView, t0: string): string | null {
  let t = (t0 ?? "").trim();
  for (const suf of ["乡兵", "兵", ""]) {
    if (suf && t.endsWith(suf)) {
      t = t.slice(0, -suf.length);
      break;
    }
  }
  if (!t) return null;
  if (view.provs.includes(t)) return t;
  const alias = view.provAlias[t];
  if (alias && view.provs.includes(alias)) return alias;
  return null;
}

/** 去掉多余的尾零：3.0000 → 3，0.5000 → 0.5。 */
export function trimNum(s: string): string {
  return s.replace(/0+$/, "").replace(/\.$/, "");
}
