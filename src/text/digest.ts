/**
 * 结算结果 → 旬报要点（`digest`）。
 *
 * 移植自 `play.py` 的 `digest` / `_ab` / `_fmt` / `_show` / `RES_WORD`。
 * 这段决定「哪些变化值得写进旬报」，旬报的数字校验又只认这里挑出来的项，
 * 所以它与 Python 必须逐字段一致——差分测试逐个结算 JSON 比对。
 *
 * **数字写法**：Python 用 `"%s" % v` 拼字，int 出 `2`、float 出 `400.0`。
 * 所以这里一律经 `pyNum(raw, v)` 取「原始字面量」，而不是 `String(v)`——
 * 否则 `d20=2` 会写成 `2.0`、`太仓 400.0` 会写成 `400`，模板旬报与 Python 就对不上，
 * 连带数字校验报假差异。`raw` 由 `parseJsonWithRaw` 提供。
 */

import { cheng } from "./numeral";
import { pyNum, pyStrOf, type RawMap } from "./jsonraw";

export const RES_WORD: Record<string, string> = {
  成: "事成",
  败: "事败",
  大成: "大成",
  大败: "大败",
};

/** 解析 `a→b` 形式的变化值；不是这种形状就返回 null。 */
export function ab(v: unknown): [number, number] | null {
  const m = /^\s*(-?[\d.]+)→(-?[\d.]+)/.exec(String(v));
  return m ? [parseFloat(m[1]!), parseFloat(m[2]!)] : null;
}

export function fmt(x: number): string {
  return x !== Math.trunc(x) ? x.toFixed(1).replace(/0+$/, "").replace(/\.$/, "") : String(Math.trunc(x));
}

/** 变化值的写法：进度→成数，其余原样 a→b。 */
export function show(k: string, v: unknown): string {
  const pair = ab(v);
  if (pair && k.endsWith("进度")) return `${cheng(pair[0])}→${cheng(pair[1])}`;
  const s = String(v);
  if (s.startsWith("新:") && k.endsWith("进度")) return `新立，已${cheng(s.slice(2))}`;
  return s.split("(")[0]!;
}

export interface Digest {
  旬: unknown;
  旨: string;
  主办: unknown;
  骰: string;
  果: string[];
  账: string[];
  事: string[];
  待圣裁: unknown[];
  政令在行?: string;
  月账?: string;
}

/** 结算 JSON → 要点。`raw` 缺省时退化为普通数字写法（只为方便调用，对拍必须传）。 */
export function digest(res: Record<string, any>, raw: RawMap = new Map()): Digest {
  const num = (path: string, v: unknown): string => pyNum(raw.get(path), v);

  const ch: Record<string, unknown> = { ...(res["变化"] ?? {}) };
  const ttl: string = res["旨"] ?? "";
  const idx = ttl.indexOf("·");
  const tgt = idx >= 0 ? ttl.slice(idx + 1) : ttl;
  const typ = idx >= 0 ? ttl.slice(0, idx) : ttl;

  const ids = new Set<string>();
  for (const m of tgt.matchAll(/E\d+/g)) ids.add(m[0]);
  for (const x of (res["主项"] ?? []) as string[]) ids.add(x);

  const isMain = (k: string): boolean => {
    const m = /^(E\d+)(.+?)(进度|势)$/.exec(k);
    if (m) return ids.has(m[1]!) || tgt.includes(m[2]!);
    if (k.startsWith("势·")) return ["查案", "任免", "拨款", "赈灾", "出兵"].includes(typ);
    if (typ === "赈灾" && (k === "太仓粮" || (k.endsWith("民心") && k.length > 2 && tgt.includes(k.slice(0, -2))))) {
      return true;
    }
    if (typ === "赏赐" && k.endsWith("忠") && tgt.includes(k.slice(0, -1))) return true;
    if (typ === "募乡兵" && k.endsWith("乡兵") && tgt.includes(k.slice(0, -2))) return true;
    if (typ === "出兵" && k.endsWith("乡兵") && tgt.includes("乡兵")) {
      const pair = ab(ch[k]);
      return Boolean(pair && pair[1] < pair[0]);
    }
    if (typ === "出兵" && ["京营", "宣大兵", "蓟镇兵", "新军"].includes(k)) {
      const pair = ab(ch[k]);
      return Boolean(pair && pair[1] < pair[0]); // 只记折损；告成增兵等算旁项
    }
    return false;
  };

  const guo: string[] = [];
  for (const [k, v] of Object.entries(ch)) {
    if (!isMain(k) || v === "销" || v === "新:0") continue; // 新颁政令/廷议无进度可言
    guo.push(`${k.replace(/^E\d+/, "").replace("势·", "")} ${show(k, v)}`);
  }

  const notes = (res["注"] ?? []) as string[];
  const BIG = /告成|平定|自散|散去|攻陷|了结|不了了之|经费|败|溃|折：|立项|颁行|廷议|未得颁行|未及动工|礼仪|非议|实付|停罢|期满|世外|^赏|厚赏|频赏|靡费|^募|练成|逃散|慑/;
  const BIG_GUO = /经费|折：|未得颁行|未及动工|礼仪|非议|实付|世外|^赏|^募/;
  const bigNotes = notes.filter((n) => BIG.test(n));
  const guoNotes = bigNotes.filter((n) => {
    const nIds = [...n.matchAll(/E\d+/g)].map((m) => m[0]);
    return nIds.some((x) => ids.has(x)) || BIG_GUO.test(n);
  });

  const zhang: string[] = [];
  const a = (res["账"] ?? {}) as Record<string, unknown>;
  const tc = ch["太仓"];
  zhang.push(
    `太仓 ${tc ? String(tc).split("(")[0] : "未动"}（税入${num("$.账.税入", a["税入"])}，军费${num(
      "$.账.军费",
      a["军费"],
    )}）`,
  );
  if ("民心" in ch) zhang.push(`民心 ${String(ch["民心"]).split("(")[0]}`);

  for (const [k, v] of Object.entries(ch)) {
    if (k === "太仓" || k === "民心" || isMain(k) || v === "销") continue;
    const pair = ab(v);
    if (!pair) continue;
    const d = Math.abs(pair[1] - pair[0]);
    if (["北虏", "倭寇", "党争"].includes(k) && (d >= 3 || (pair[0] < 70 && 70 <= pair[1]) || (pair[0] < 80 && 80 <= pair[1]))) {
      zhang.push(`${k} ${show(k, v)}`);
    } else if (["内帑", "太仓粮"].includes(k) && d > 0) {
      zhang.push(`${k} ${show(k, v)}`);
    } else if (k.endsWith("民心") && k !== "其余诸省民心" && d >= 5) {
      zhang.push(`${k} ${show(k, v)}`);
    } else if (k.endsWith("存粮") && d >= 2) {
      zhang.push(`${k} ${show(k, v)}`);
    }
  }

  const ev = (res["随机事件"] ?? {}) as Record<string, unknown>;
  const shi: string[] = [
    `${ev["事件"] ?? "无事"}${ev["省"] ? `（${ev["省"]}）` : ""}${ev["后果"] ? `：${ev["后果"]}` : ""}`,
  ];
  shi.push(...((res["必发"] ?? []) as string[]));
  shi.push(...bigNotes.filter((n) => !guoNotes.includes(n)));

  const j = (res["判定"] ?? {}) as Record<string, any>;
  const mod = Object.values((j["修正"] ?? {}) as Record<string, number>).reduce((x, y) => x + y, 0);
  const modText = mod >= 0 ? `+${mod}` : String(mod); // Python "%+d" 对 0 给 "+0"

  let gu =
    `d20=${num("$.判定.d20", j["d20"])}，修正${modText}，合${num("$.判定.合计", j["合计"])}，` +
    `DC${num("$.判定.DC", j["DC"])}——${pyStrOf(RES_WORD[j["结果"]] ?? j["结果"])}`;
  if (j["结果"] === "待票拟") gu = "世外之事，不掷骰——待内阁票拟、司礼监批红，呈皇上裁定";
  if (j["DC构成"] === "赏赐·不掷骰") gu = "赏赐不掷骰——照数颁赏";
  if (j["DC构成"] === "募兵·不掷骰") gu = "募兵不掷骰——照数募成";

  const wz = (res["魏芷凝"] ?? {}) as Record<string, any>;
  if (wz["触发"]) {
    const dc = Number(wz["DC"] ?? 0);
    gu = `魏芷凝d6=${num("$.魏芷凝.d6", wz["d6"])}${pyStrOf(wz["效果"] ?? "")}（DC${dc >= 0 ? "+" : ""}${dc}）；` + gu;
  }

  const dg: Digest = {
    旬: res["旬"] ?? null,
    旨: ttl.replace(/^开放·/, ""),
    主办: res["主办"] ?? null,
    骰: gu,
    果: guo.concat(guoNotes),
    账: zhang,
    事: shi,
    待圣裁: (res["待圣裁"] ?? []) as unknown[],
  };
  if (res["政令在行"]) dg.政令在行 = res["政令在行"];
  if (res["月账"]) {
    const m = res["月账"] as Record<string, unknown>;
    dg.月账 =
      `${pyStrOf(m["月"])}：税入${num("$.月账.税入", m["税入"])}，军费${num("$.月账.军费", m["军费"])}，` +
      `支出${num("$.月账.支出", m["支出"])}，净${num("$.月账.净", m["净"])}，` +
      `太仓${num("$.月账.太仓", m["太仓"])}，民心${num("$.月账.民心", m["民心"])}`;
  }
  return dg;
}

/** 不调模型的旬报（模型失败或数不合格时兜底；数字全取自要点）。 */
export function templateReport(dg: Digest, edict: string): string {
  const L = [
    `【${pyStrOf(dg.旬)}·旬报】`,
    `旨：${edict || dg.旨}（${pyStrOf(dg.主办)}主办）${dg.政令在行 ? `；政令在行：${dg.政令在行}` : ""}`,
    `骰：${dg.骰}。`,
    `果：${dg.果.join("；") || "无大进退"}。`,
    `账：${dg.账.join("；")}。`,
    `事：${dg.事.join("；")}。`,
    `待圣裁：${dg.待圣裁.map(pyStrOf).join("；") || "无"}。`,
  ];
  if (dg.月账) L.push(`月账：${dg.月账}。`);
  return L.slice(0, 8).join("\n");
}
