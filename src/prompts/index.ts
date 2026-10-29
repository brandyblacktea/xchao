/**
 * 提示词模板。**所有 prompt 只放这里**（SPEC §5.7 末条）。
 *
 * 移植自 `play.py` 的 `PARSE_SYS` / `parse_prompt` / `REPORT_SYS` / `report_prompt`
 * 与 `PLAY_DUTY`。逐字照搬，不"顺手改进文风"——提示词是行为契约，改一个字就会让
 * 模型解析准确率与旬报风格漂移，而这两样都有既有样本可对照（`tools/play_test.py`）。
 *
 * 与 Python 的差别只有一处：Python 的 `parse_prompt` 从 `sim.py` 的 `ACT_ARGS` /
 * `EDICTS` / `roster_map` / `duty_text` 现取元数据；这里改成从**调用方传入的
 * `EngineMeta`** 取（那份元数据由引擎自己在启动时吐一次，见 `src/engine-client/meta.ts`）。
 * 理由：这些是规则数据，不该在 TS 里抄一份——抄了就会随引擎迭代而过期。
 */

import type { Digest } from "@/text/digest";

/** 解析旨意的 system 提示词（照 `play.PARSE_SYS`）。 */
export const PARSE_SYS =
  "你是X朝起居注的旨意书记，只把皇上原话翻成一条命令，严格只输出一个JSON对象，不输出任何别的字。";

/** 写旬报的 system 提示词（照 `play.REPORT_SYS`）。 */
export const REPORT_SYS =
  "你是X朝起居注·判官，中立裁判，用浅古风写旬报。只输出旬报正文，不加解释。";

/** 「按职掌」主办名单的配对表（照 `play.PLAY_DUTY`）。 */
export const PLAY_DUTY: [string, string][] = [
  ["户部", "户部"],
  ["兵部", "兵部"],
  ["工部", "工部"],
  ["都察院", "都察院"],
  ["锦衣卫", "锦衣卫"],
  ["内帑", "贵妃·总会"],
  ["吏部", "吏部"],
];

/** 引擎元数据（由 Python 侧吐出，TS 不抄一份）。 */
export interface EngineMeta {
  /** act 的参数表：`flag` 是提示词里用的旗标名（`on-done`），`name` 是 dest 名（`on_done`） */
  actArgs: { name: string; flag: string; help?: string; used: string[] }[];
  /** 旨意类别名 → 说明（只含 cat=旨意 的） */
  edicts: { name: string; doc: string }[];
  /** 旨意类别名表（TYPES） */
  types: string[];
  /** 省名表 */
  provs: string[];
  /** 名册：姓名 → 职务 */
  roster: Record<string, string>;
  /** 名册派系（旧档组织视图兜底用；引擎常量自带，存档名册则以存档为准） */
  rosterFacs?: Record<string, string>;
  /**
   * 缺名册旧档启用组织扩展时用的默认名册 = **当前世界实际生效的旧语义**
   * （`sim.roster_map(w)` 缺字段时返回的 `sim.ROSTER`），只补所属/分管。
   * 不含 `ROSTER_FIX` 那次「首事物化更正」（那是 `roster init` 的显式动作）。
   */
  rosterDefaults?: { name: string; post: string; fac: string; org: string; fen: string; since?: number; by?: string }[];
  /** 「更正后的新局剧本」（含 `ROSTER_FIX`）：技术启用**不采用**，仅作对照与显式迁移用。 */
  rosterCorrected?: { name: string; post: string; fac: string; org: string; fen: string; since?: number; by?: string }[];
  /** 流程参数表（`auto.CFG_SPEC`）：默认值/上下限/说明。F04 越界校验的唯一来源。 */
  cfgSpec?: { name: string; default: unknown; min: number | null; max: number | null; doc: string; type?: "int" | "float" | "list" | "dict" | "str" | "bool" }[];
  /** 事件路由初值（`auto.ROUTE0`）：判断某个路由类目是否已存在。 */
  route0?: Record<string, Record<string, unknown>>;
  /** 存档是否有 xiang 键 */
  hasXiang: boolean;
  /** 存档是否开了 ABM */
  abm: boolean;
  /** 政令表（只在 abm 开时用） */
  policies?: { name: string; provs: string[]; rng: [number, number]; turns: number; doc: string }[];
}

/** 在办事项的简述（对应 `w["active"]`）。 */
export interface ActiveItem {
  id: string;
  t: string;
  k?: string;
  cost?: number;
}

/** 「按职掌」主办名单：`[(职掌名, 职务)]` → 「户部 顾惜珠、…」；出缺者略去。 */
export function dutyText(roster: Record<string, string>, duty: [string, string][]): string {
  const out: string[] = [];
  for (const [label, post] of duty) {
    const name = Object.keys(roster).find((k) => roster[k] === post);
    if (name) out.push(`${label} ${name}`);
  }
  return out.join("、");
}

/** 解析旨意的 user 提示词（照 `play.parse_prompt`）。 */
export function parsePrompt(meta: EngineMeta, active: ActiveItem[], edict: string): string {
  const acts: string[] = [];
  for (const a of meta.actArgs) {
    // 提示词里写旗标名（`on-done`），与 Python 的 `flags[0][2:]` 一致
    if (["type", "seed", "text"].includes(a.flag)) continue;
    if (a.flag === "from" && !meta.hasXiang) continue; // 未募乡兵的存档：提示词不提 from
    const only =
      a.used.length > 0 && a.used.length < meta.types.length ? `（仅 ${[...a.used].sort().join("/")}）` : "";
    acts.push(`${a.flag}${only}${a.help ? "：" + a.help : ""}`);
  }

  const KIND: Record<string, string> = {
    case: "案件",
    decide: "待圣裁",
    project: "工程",
    policy: "新政",
    rebel: "叛乱",
  };
  const ev = active
    .map(
      (e) =>
        `${e.id} ${e.t}（${KIND[e.k ?? ""] ?? e.k ?? ""}${e.cost ? `，所需${e.cost}万两` : ""}）`,
    )
    .join("；");
  const roster = Object.entries(meta.roster)
    .map(([n, post]) => `${n}(${post})`)
    .join("、");
  const types = meta.edicts.map((e) => `${e.name}：${e.doc}`).join("；");
  const abm = meta.abm;
  const rejectWords = abm ? "走 policy" : "加赋、减税";

  let text =
    `皇上原话：「${edict}」\n\n` +
    `可用命令 cmd：act（下旨，推进一旬）、status（问国势）、undo（收回成命）、reject（无法映射或含糊）。\n` +
    `act 的 type 只能是：${types}。\n` +
    `act 的参数（键名照写，值一律用字符串）：${acts.join("，")}。\n` +
    `在办事项：${ev || "无"}。\n省名只有：${meta.provs.join("、")}。\n主办人选（按职掌）：${roster}。\n` +
    `规则：target 优先用在办事项 id；拨款/查案对新事项写名称；出兵 target 只能是 北虏、倭寇 或叛乱事项 id；赈灾 target 是省名。` +
    `赏赐（赏银）：target 写名册中人的原名，或某地将士（宣大将士、京营将士、浙兵…）；amount 万两，可小数（五十两→"0.005"，一千两→"0.1"）；` +
    `src 只填 内帑 或 太仓，皇上没说就不填（缺省内帑）；actor 可不填（缺省由管该库者经办）；赏官职/升迁是任免，不是赏赐。` +
    `募乡兵：target 写省名（浙闽→浙江；福建/广东→其余诸省），troops 写万人（三万→"3"），钱数由脚本按例算、不填 amount；src 只填 内帑 或 太仓，没说不填（缺省太仓）；actor 可不填（缺省兵部）。` +
    `用乡兵出兵（如「以浙江乡兵剿倭」）：type=出兵，from 写 "乡兵:省名"；没说乡兵就不填 from（照旧用京营/宣大兵）。` +
    `旨意没说钱数就不填 amount（不替皇上加钱）；皇上说「酌拨」才按事项所需拨。数额单位万两/万石/万人，写阿拉伯数字（三十万两→"30"）。` +
    `actor 必填，按职掌选一位（${dutyText(meta.roster, PLAY_DUTY)}）。` +
    `一旨含多事只取最主要一件。以下一律 cmd=reject（宁可 reject，不得硬套到以上各类）：开海、通商、选秀、${rejectWords}、科举、立法、改制、营建以外的杂事；` +
    `没有明确对象或含糊到无法定对象（如「那件事」）。reject 时在 why 里用一句话说明。\n` +
    `note 填皇上原话。\n输出格式：{"cmd":"act|status|undo|reject","args":{"type":"…","target":"…",…},"why":"一句话"}`;

  if (abm) {
    text +=
      `\n可用 cmd 多一个 policy（登记政令，不推进回合）。已登记政令：${meta.policies
        ?.map(
          (p) =>
            `${p.name}（省：${p.provs.join("、")}；取值：${p.rng[0]}–${p.rng[1]}；` +
            `${p.turns > 0 ? `${p.turns}旬` : "直到取消"}；${p.doc}）`,
        )
        .join("；")}。\n` +
      `policy 的 args 只用 set/clear/turns：登记用 set（"政令名:省=成数"，可带 turns），取消用 clear（"政令名:省"）。没说成数/期限就不填（脚本用默认）。\n` +
      `输出格式：{"cmd":"policy","args":{"set":"加派:北直隶=0.1","turns":"9"}} 或 {"cmd":"policy","args":{"clear":"加派:北直隶"}}`;
  }
  return text;
}

/** 旬报的 user 提示词（照 `play.report_prompt`）。 */
export function reportPrompt(dg: Digest, edict: string): string {
  return (
    `皇上原旨：「${edict}」\n本旬要点（已按规矩挑好主要变化；唯一事实来源）：\n` +
    `${JSON.stringify(dg, null, 1)}\n\n` +
    `按下列格式写旬报，最多 8 行，浅古风：\n【<旬>·旬报】\n旨：<旨意大意>（<主办>主办）${
      dg.政令在行 ? `，句末加「政令在行：${dg.政令在行}」` : ""
    }\n骰：…——事成/事败/大成/大败。\n` +
    `果：先用四到八字古风概括成败与代价（不带数字），再列要点「果」里的项\n账：只写要点「账」里的项\n事：…\n待圣裁：…\n${
      dg.月账 ? "月账：…（照要点月账）\n" : ""
    }` +
    `铁律：①所有数字原样取自要点，不得计算、换算、四舍五入或编造；②进度一律照要点写成数（如「二成→八成五」），不得改写成阿拉伯数字或百分数；` +
    `③每个数紧跟它所属的对象（省、事项、太仓、民心），不得张冠李戴；④不另列要点之外的进度或各省小增减；⑤不美化、不改骰，失败照实写，代价写出来。`
  );
}
