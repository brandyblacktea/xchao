/**
 * 预设：「嘉靖初设职权」`jiajing-v1`（SPEC §2.23.7；产品决策 2026-10-30 决策二，
 * 以及《预设可调与政令验权》第二节：六种政令只验承办）。
 *
 * ## 这是什么
 *
 * 一份**手工编写、可逐条审阅**的职权数据包：岗位常设权力（`PowerRow`）、事项的
 * 主办／协办／督办要求（`RequirementRow`）、拟旨／御览／用印／传达／承办节点
 * （`FlowRoleRow`）。
 *
 * **本文件只是数据，不接入任何执行路径。**
 * - 首次技术映射 `seedOrgExt` 保持零职权（SPEC §2.23.6／§2.23.7），本包不改变
 *   新局与旧档的默认基线；
 * - 装载操作（`apply-power-preset`）与预览差异属于 T04 切片三，不在本包内实现；
 * - 不新设岗位、不新设事项类别、不新增规则数值。
 *
 * ## 岗位引用：为什么用「编写命名空间」而不是直接写某个存档的 ID
 *
 * `seedOrgExt(namespace, roster)` 的岗位稳定 ID 由**存档命名空间**（实际是 saveId）
 * 派生（见 `src/lib/org/seed.ts:stableId`），所以任何静态预设都不可能直接引用
 * 一份真实存档里的 ID。本包的做法：
 *
 * 1. 用固定的编写命名空间 `PRESET_NAMESPACE` 把「组织名 + 岗位名」算成一组
 *    **可复现的编写 ID**，包内 `PowerRow.positionId` 一律引用它；
 * 2. `POSITION_REFS` 同时保留 `(unit, name)`，供 T04 切片三装载到某份存档时按业务键
 *    重新绑定该存档的稳定 ID（不按 ID 硬套、不按姓名猜、不新设岗位）；
 * 3. 本包覆盖的岗位 = 默认世界 `seedOrgExt` 实际产出的 15 个岗位，且**正好覆盖**
 *    （见 `tests/org-preset-jiajing.test.ts`）。
 *
 * ## 审阅口径
 *
 * - 事项类别只用引擎已有旨意类型（`sim.py` 的 `types`）与政令（`policies`）：七类旨意
 *   ＋ 加派、蠲免、清丈、开中、清勾、一条鞭；流程节点只用 schema 的
 *   draft/review/seal/dispatch/handle。政令只验承办、不掷骰，故不设账本与额度。
 * - 账本只用 SPEC §2.2 的三个账本：太仓、内帑、总会。
 * - 额度单位只用 `PowerRow.limitUnit` 允许的枚举（万两／万石／万人／两／石）。
 * - 每条权力都写 `basis`（明代该衙门职掌，或现行游戏规则出处），便于产品方审阅；
 *   条目数值是可审阅的初设值，不是新平衡规则。
 *
 * 注意：本模块在导入时用 `stableId` 推导编写 ID，只应被服务端代码/测试引用，
 * 不要放进客户端组件（`seed.ts` 依赖 `node:crypto`）。
 */

import type { FlowRoleRow, PowerRow, RequirementRow } from "../schema";
import { stableId } from "../seed";

/** 预设标识。装载操作以它引用本包（T04 切片三）。 */
export const PRESET_ID = "jiajing-v1";

/**
 * 编写命名空间：默认世界没有真实 saveId，用固定命名空间播种出的岗位 ID 作为
 * 包内引用口径。装载到真实存档时必须按 `POSITION_REFS` 的 `(unit, name)` 重新绑定。
 */
export const PRESET_NAMESPACE = "jiajing-v1";

/** 预设引用到的岗位：编写 ID + 业务键（组织名、岗位名）+ 职掌说明。 */
export interface PresetPositionRef {
  /** 按 `PRESET_NAMESPACE` 播种得到的岗位稳定 ID（包内引用口径）。 */
  id: string;
  /** 旧名册的组织名（`roster[].org`），装载时按它找组织。 */
  unit: string;
  /** 旧名册的岗位名（`roster[].post`），装载时按它找岗位。 */
  name: string;
  /** 该岗位在明制下的职掌，仅供审阅对照；运转时不写死人物。 */
  duties: string;
  /** 依据（明代职掌出处或本仓库规则位置）。 */
  basis: string;
}

function position(unit: string, name: string, duties: string, basis: string): PresetPositionRef {
  return {
    id: stableId(PRESET_NAMESPACE, "p", JSON.stringify([unit, name])),
    unit,
    name,
    duties,
    basis,
  };
}

/* ── 默认世界实际产出的 15 个岗位（seedOrgExt 对默认名册；不新设岗位） ── */

const NEIGE = position(
  "朝廷",
  "首辅·内阁",
  "票拟章奏、拟旨辅政，为嘉靖初制拟旨节点岗位",
  "明制内阁职掌票拟；SPEC §2.22 将拟旨列为独立职权节点",
);
const HUBU = position(
  "朝廷",
  "户部",
  "掌天下财赋、太仓银粮出纳与灾伤赈济覆议",
  "明制户部职掌；SPEC §2.2 太仓、§2.5 拨款／赈灾",
);
const LIBU_RENSHI = position(
  "朝廷",
  "吏部",
  "掌文官铨选、考课与任免",
  "明制吏部职掌；SPEC §2.5 任免",
);
const BINGBU = position(
  "朝廷",
  "兵部",
  "掌武选、调兵遣将与乡兵招募",
  "明制兵部职掌；SPEC §2.5 出兵、§2.7 募乡兵",
);
const GONGBU = position(
  "朝廷",
  "工部",
  "掌营造、水利河工与工程核估",
  "明制工部职掌；SPEC §2.5 拨款、赈灾的工程环节",
);
const LIBU_LIDIAN = position(
  "朝廷",
  "礼部",
  "掌礼仪、典礼与颁赏仪制",
  "明制礼部职掌；SPEC §2.6 赏赐",
);
const XINGBU = position(
  "朝廷",
  "刑部",
  "掌刑名、审谳，三法司之一",
  "明制刑部职掌；SPEC §2.5 查案",
);
const DUCHAYUAN = position(
  "朝廷",
  "都察院",
  "纠劾百司、巡按地方，稽核钱粮与刑狱、监军纪功",
  "明制都察院职掌；SPEC §2.5 各事项的监督环节",
);
const YANGUAN = position(
  "朝廷",
  "言官",
  "掌谏诤、弹劾与拾遗，风闻言事",
  "明制科道官职掌；SPEC §2.23.1 岗位常设权力",
);
const SILIJIAN = position(
  "朝廷",
  "司礼监",
  "掌御用宝玺、传奉旨意，掌内廷出纳",
  "明制司礼监职掌；SPEC §2.22 用印／传达节点、§2.6 赏赐自内帑",
);
const YUMAJIAN = position(
  "朝廷",
  "御马监",
  "掌御厩马政与禁兵，备军马、协理禁军",
  "明制御马监职掌；SPEC §2.5 出兵、§2.7 募乡兵的马政环节",
);
const JINYIWEI = position(
  "朝廷",
  "锦衣卫",
  "掌侦缉、诏狱与查抄赃证",
  "明制锦衣卫职掌；SPEC §2.5 查案",
);
const ZONGHUI_ZONGCAI = position(
  "总会",
  "贵妃·总会",
  "兼任总会总裁，掌内帑皇产总会的注资与支出",
  "SPEC §2.14 总会；P1b 兼任契约（宫廷身份与总会财务分别记录）",
);
const ZONGHUI_CFO = position(
  "总会",
  "淑妃",
  "兼任总会 CFO，掌总会账目复核与月结年结",
  "SPEC §2.14 总会；P1b 兼任契约",
);
const ZONGHUI_COO = position(
  "总会",
  "内廷",
  "兼任总会 COO，掌总会采办与出入库",
  "SPEC §2.14 总会；P1b 兼任契约",
);

/**
 * 预设覆盖的全部岗位（默认世界的 15 个岗位，一一对应）。
 *
 * 审阅时看两件事：`unit + name` 是否与默认世界 `seedOrgExt` 产出一致（不新设岗位），
 * 以及每行 `duties/basis` 是否对得上明代职掌或当前规则。
 */
export const POSITION_REFS: readonly PresetPositionRef[] = [
  NEIGE,
  HUBU,
  LIBU_RENSHI,
  BINGBU,
  GONGBU,
  LIBU_LIDIAN,
  XINGBU,
  DUCHAYUAN,
  YANGUAN,
  SILIJIAN,
  YUMAJIAN,
  JINYIWEI,
  ZONGHUI_ZONGCAI,
  ZONGHUI_CFO,
  ZONGHUI_COO,
];

/**
 * 岗位常设权力。
 *
 * 每条对应一个岗位可办的**引擎事项类别**（或流程节点），带范围、账本、额度与依据。
 * 装载时（T04 切片三）由装载操作按 `positionId` 绑定到目标存档的岗位，并把
 * `power.id` 追加进该岗位的 `powerIds`；本包不写岗位、不写任职。
 */
export const POWERS: PowerRow[] = [
  /* ── 内阁 ── */
  {
    id: "pw_jj_neige_piaoni",
    positionId: NEIGE.id,
    actions: ["任免"],
    unitScope: ["*"],
    objectScope: ["*"],
    basis: "明制内阁职掌票拟，任免旨意由内阁覆奏票拟；对应 SPEC §2.22 拟旨前的票拟与 §2.23.1 岗位常设权力。",
  },
  {
    id: "pw_jj_neige_nizhi",
    positionId: NEIGE.id,
    actions: ["draft"],
    unitScope: ["*"],
    objectScope: ["*"],
    basis: "SPEC §2.22：拟旨是独立职权，不能由 piao_posts（票拟职务）自动推出；嘉靖初制由内阁首辅领拟旨。",
  },

  /* ── 司礼监 ── */
  {
    id: "pw_jj_silijian_yongyin",
    positionId: SILIJIAN.id,
    actions: ["seal"],
    unitScope: ["*"],
    objectScope: ["*"],
    basis: "明制司礼监掌印太监掌御用宝玺；SPEC §2.22 用印为独立节点，须显式配置。",
  },
  {
    id: "pw_jj_silijian_chuanda",
    positionId: SILIJIAN.id,
    actions: ["dispatch"],
    unitScope: ["*"],
    objectScope: ["*"],
    basis: "明制司礼监传奉旨意、收发章奏；SPEC §2.22 传达为独立节点，须显式配置。",
  },
  {
    id: "pw_jj_silijian_shangci",
    positionId: SILIJIAN.id,
    actions: ["赏赐"],
    unitScope: ["*"],
    objectScope: ["*"],
    ledger: "内帑",
    limitAmount: 10,
    limitUnit: "万两",
    basis: "赏赐缺省出自内帑（SPEC §2.6；sim.py 补缺省 src=内帑）；内廷出纳由司礼监承旨办理。额度为初设常设上限，可按平衡设计调整。",
  },

  /* ── 户部 ── */
  {
    id: "pw_jj_hubu_boqian",
    positionId: HUBU.id,
    actions: ["拨款"],
    unitScope: ["*"],
    objectScope: ["*"],
    ledger: "太仓",
    limitAmount: 50,
    limitUnit: "万两",
    basis: "明制户部掌天下财赋、太仓银库；SPEC §2.2 太仓 tc、§2.5 拨款。额度为初设常设上限，单笔仍受圣裁与太仓存量约束。",
  },
  {
    id: "pw_jj_hubu_zhenzai",
    positionId: HUBU.id,
    actions: ["赈灾"],
    unitScope: ["*"],
    objectScope: ["*"],
    ledger: "太仓",
    limitAmount: 50,
    limitUnit: "万两",
    basis: "明制灾伤蠲赈由户部覆议、动支太仓钱粮；SPEC §2.5 赈灾。额度为初设常设上限。",
  },
  {
    id: "pw_jj_hubu_muxiang",
    positionId: HUBU.id,
    actions: ["募乡兵"],
    unitScope: ["*"],
    objectScope: ["*"],
    ledger: "太仓",
    limitAmount: 10,
    limitUnit: "万两",
    basis: "SPEC §2.7 募乡兵先付募兵银；募兵银由户部筹措、核销（太仓出）。额度为初设常设上限。",
  },
  {
    id: "pw_jj_hubu_zhengling",
    positionId: HUBU.id,
    actions: ["加派", "蠲免", "清丈", "开中", "一条鞭"],
    unitScope: ["*"],
    objectScope: ["*"],
    basis: "明制户部掌田赋加派与蠲免、田亩清丈、盐法开中与赋役一条鞭；SPEC §2.13 政令由户部主办。政令只登记国策参数、不掷骰、不动支银两，故不设账本与额度。",
  },

  /* ── 吏部 ── */
  {
    id: "pw_jj_libu_renmian",
    positionId: LIBU_RENSHI.id,
    actions: ["任免"],
    unitScope: ["*"],
    objectScope: ["*"],
    basis: "明制吏部掌文官铨选、考课与任免；SPEC §2.5 任免由吏部主办。",
  },

  /* ── 兵部 ── */
  {
    id: "pw_jj_bingbu_chubing",
    positionId: BINGBU.id,
    actions: ["出兵"],
    unitScope: ["*"],
    objectScope: ["*"],
    limitAmount: 5,
    limitUnit: "万人",
    basis: "明制兵部掌武选、调兵遣将；SPEC §2.5 出兵。调兵人数为初设常设上限，出征仍须圣裁。",
  },
  {
    id: "pw_jj_bingbu_muxiang",
    positionId: BINGBU.id,
    actions: ["募乡兵"],
    unitScope: ["*"],
    objectScope: ["*"],
    limitAmount: 2,
    limitUnit: "万人",
    basis: "SPEC §2.7 乡兵招募、军籍与成军归兵部；募兵银仍由户部筹措。额度为初设常设上限。",
  },
  {
    id: "pw_jj_bingbu_qinggou",
    positionId: BINGBU.id,
    actions: ["清勾"],
    unitScope: ["*"],
    objectScope: ["*"],
    basis: "明制兵部掌军籍、清军勾补（勾回逃军充实军额）；SPEC §2.13 清勾由兵部主办。政令不掷骰、不动支银两，故不设账本与额度。",
  },

  /* ── 工部 ── */
  {
    id: "pw_jj_gongbu_yingzao",
    positionId: GONGBU.id,
    actions: ["拨款"],
    unitScope: ["*"],
    objectScope: ["*"],
    basis: "明制工部掌营造、水利工程，工程拨款须工部核估工料；SPEC §2.5 拨款的工程协办环节。",
  },
  {
    id: "pw_jj_gongbu_shuili",
    positionId: GONGBU.id,
    actions: ["赈灾"],
    unitScope: ["*"],
    objectScope: ["*"],
    basis: "明制工部掌水利河工，灾伤修築为其职掌；SPEC §2.5 赈灾的工程协办环节。",
  },

  /* ── 礼部 ── */
  {
    id: "pw_jj_libu_banshang",
    positionId: LIBU_LIDIAN.id,
    actions: ["赏赐"],
    unitScope: ["*"],
    objectScope: ["*"],
    basis: "明制礼部掌礼仪、颁赏仪制；SPEC §2.6 赏赐的典礼仪制协办环节（赏赐不掷骰）。",
  },

  /* ── 刑部 ── */
  {
    id: "pw_jj_xingbu_shenyan",
    positionId: XINGBU.id,
    actions: ["查案"],
    unitScope: ["*"],
    objectScope: ["*"],
    basis: "明制刑部掌刑名、审谳，与都察院、大理寺合称三法司；SPEC §2.5 查案由刑部主办。",
  },

  /* ── 都察院（监督侧，按事项分设常设权力） ── */
  {
    id: "pw_jj_duchayuan_fengxian",
    positionId: DUCHAYUAN.id,
    actions: ["查案", "赏赐"],
    unitScope: ["*"],
    objectScope: ["*"],
    basis: "明制都察院纠劾百司、问刑、稽核赏赉；SPEC §2.5 查案与 §2.6 赏赐的督办环节。",
  },
  {
    id: "pw_jj_duchayuan_kaocha",
    positionId: DUCHAYUAN.id,
    actions: ["任免"],
    unitScope: ["*"],
    objectScope: ["*"],
    basis: "明制都察院参与考察、拾遗与纠劾选官不公；SPEC §2.5 任免的督办环节。",
  },
  {
    id: "pw_jj_duchayuan_jianjun",
    positionId: DUCHAYUAN.id,
    actions: ["出兵"],
    unitScope: ["*"],
    objectScope: ["*"],
    basis: "明制都察院御史监军、纪功、纠劾失律；SPEC §2.5 出兵的督办环节。",
  },
  {
    id: "pw_jj_duchayuan_heqian",
    positionId: DUCHAYUAN.id,
    actions: ["拨款", "赈灾"],
    unitScope: ["*"],
    objectScope: ["*"],
    basis: "明制都察院巡按稽核钱粮、纠劾侵冒；SPEC §2.5 拨款与赈灾的督办环节。",
  },
  {
    id: "pw_jj_duchayuan_xunan",
    positionId: DUCHAYUAN.id,
    actions: ["募乡兵"],
    unitScope: ["*"],
    objectScope: ["*"],
    basis: "明制巡按御史督募、稽核兵额；SPEC §2.7 募乡兵的督办环节。",
  },
  {
    id: "pw_jj_duchayuan_zhengling",
    positionId: DUCHAYUAN.id,
    actions: ["加派", "蠲免", "清丈", "开中", "清勾", "一条鞭"],
    unitScope: ["*"],
    objectScope: ["*"],
    basis: "明制都察院巡按御史稽查田赋、盐法、军籍与赋役改革，纠劾奉行不力；SPEC §2.13 六种政令的督办环节。政令不掷骰、不动支银两，故不设账本与额度。",
  },

  /* ── 言官 ── */
  {
    id: "pw_jj_yanguan_fengxian",
    positionId: YANGUAN.id,
    actions: ["任免", "查案"],
    unitScope: ["*"],
    objectScope: ["*"],
    basis: "明制科道官掌谏诤、弹劾、拾遗，风闻言事；SPEC §2.23.1 岗位常设权力（本期不列入事项角色要求，供权责匹配与弹劾场景使用）。",
  },

  /* ── 御马监 ── */
  {
    id: "pw_jj_yumajian_mazheng",
    positionId: YUMAJIAN.id,
    actions: ["出兵", "募乡兵"],
    unitScope: ["*"],
    objectScope: ["*"],
    basis: "明制御马监掌御厩马政、禁兵；SPEC §2.5 出兵与 §2.7 募乡兵的马政／禁兵协办环节。",
  },

  /* ── 锦衣卫 ── */
  {
    id: "pw_jj_jinyiwei_zhenji",
    positionId: JINYIWEI.id,
    actions: ["查案"],
    unitScope: ["*"],
    objectScope: ["*"],
    basis: "明制锦衣卫掌侦缉、诏狱、查抄；SPEC §2.5 查案的缉捕协办环节。",
  },

  /* ── 总会（内帑皇产独立账本；三妃兼任，只管内帑／总会出入） ── */
  {
    id: "pw_jj_zonghui_zongcai_boqian",
    positionId: ZONGHUI_ZONGCAI.id,
    actions: ["拨款"],
    unitScope: ["*"],
    objectScope: ["*"],
    ledger: "总会",
    limitAmount: 10,
    limitUnit: "万两",
    basis: "SPEC §2.14 总会为内帑皇产独立账本（zh）；总裁掌总会注资与皇产支出。账本铁律：内帑↔总会只走注资与年结分红。额度为初设常设上限。",
  },
  {
    id: "pw_jj_zonghui_cfo_hezhang",
    positionId: ZONGHUI_CFO.id,
    actions: ["拨款"],
    unitScope: ["*"],
    objectScope: ["*"],
    ledger: "总会",
    limitAmount: 10,
    limitUnit: "万两",
    basis: "SPEC §2.14 总会 CFO 掌账目复核与月结年结；本项限定总会账本内的拨款核签。",
  },
  {
    id: "pw_jj_zonghui_coo_caiban",
    positionId: ZONGHUI_COO.id,
    actions: ["拨款"],
    unitScope: ["*"],
    objectScope: ["*"],
    ledger: "总会",
    limitAmount: 10,
    limitUnit: "万两",
    basis: "SPEC §2.14 总会 COO 掌采办与出入库；本项限定总会账本内的采办支出。",
  },
];

/**
 * 事项要求（主办／协办／督办）。
 *
 * 覆盖七类旨意（`sim.py` 的 `types`）与六种政令（`policies`）。`needPowerIds` 引用的
 * 权力必须在其 `actions` 里包含对应事项（测试会断言），这样权责匹配才有可判依据；
 * 具体吃骰系数与匹配档位属于待平衡设计（SPEC §2.23.2／§2.23.4），本包不写数值。
 * 政令只验承办（主办与督办），不设协办、不掷骰、不写账本与额度（SPEC §2.13）。
 */
export const REQUIREMENTS: RequirementRow[] = [
  {
    action: "拨款",
    roles: {
      host: {
        task: "核定工程项目与数额，动支太仓银",
        needPowerIds: ["pw_jj_hubu_boqian"],
        needResources: ["银"],
      },
      assist: {
        task: "核估工料与工程进度，覆核营造方案",
        needPowerIds: ["pw_jj_gongbu_yingzao"],
      },
      supervise: {
        task: "稽核钱粮出入，纠劾侵冒",
        needPowerIds: ["pw_jj_duchayuan_heqian"],
      },
    },
  },
  {
    action: "任免",
    roles: {
      host: {
        task: "开具缺员与拟任人选，覆核资历考课",
        needPowerIds: ["pw_jj_libu_renmian"],
        needApproval: true,
      },
      assist: {
        task: "票拟旨意、覆奏任免",
        needPowerIds: ["pw_jj_neige_piaoni"],
      },
      supervise: {
        task: "考察拾遗，纠劾选官不公",
        needPowerIds: ["pw_jj_duchayuan_kaocha"],
      },
    },
  },
  {
    action: "赈灾",
    roles: {
      host: {
        task: "覆议灾伤、动支太仓钱粮赈济",
        needPowerIds: ["pw_jj_hubu_zhenzai"],
        needResources: ["银", "粮"],
      },
      assist: {
        task: "修築水利、监放赈粮",
        needPowerIds: ["pw_jj_gongbu_shuili"],
      },
      supervise: {
        task: "巡按灾区、稽核赈务",
        needPowerIds: ["pw_jj_duchayuan_heqian"],
      },
    },
  },
  {
    action: "出兵",
    roles: {
      host: {
        task: "调兵筹饷、主持征讨",
        needPowerIds: ["pw_jj_bingbu_chubing"],
        needResources: ["银", "兵"],
        needApproval: true,
      },
      assist: {
        task: "备马匹军械、协理禁兵",
        needPowerIds: ["pw_jj_yumajian_mazheng"],
      },
      supervise: {
        task: "监军纪功、纠劾失律",
        needPowerIds: ["pw_jj_duchayuan_jianjun"],
      },
    },
  },
  {
    action: "查案",
    roles: {
      host: {
        task: "审谳刑名、核定罪名",
        needPowerIds: ["pw_jj_xingbu_shenyan"],
      },
      assist: {
        task: "侦缉逮捕、查抄赃证",
        needPowerIds: ["pw_jj_jinyiwei_zhenji"],
      },
      supervise: {
        task: "纠劾百司、覆核刑狱",
        needPowerIds: ["pw_jj_duchayuan_fengxian"],
      },
    },
  },
  {
    action: "赏赐",
    roles: {
      host: {
        task: "掌内帑出纳、核发赏赉",
        needPowerIds: ["pw_jj_silijian_shangci"],
      },
      assist: {
        task: "拟议礼仪、颁赏仪制",
        needPowerIds: ["pw_jj_libu_banshang"],
      },
      supervise: {
        task: "稽核赏赉，纠劾滥赏",
        needPowerIds: ["pw_jj_duchayuan_fengxian"],
      },
    },
  },
  {
    action: "募乡兵",
    roles: {
      host: {
        task: "核定省分兵额、招募成军",
        needPowerIds: ["pw_jj_bingbu_muxiang"],
        needResources: ["银", "兵"],
      },
      assist: {
        task: "筹措募兵银与粮饷",
        needPowerIds: ["pw_jj_hubu_muxiang"],
      },
      supervise: {
        task: "巡按督募、稽核兵额",
        needPowerIds: ["pw_jj_duchayuan_xunan"],
      },
    },
  },

  /* ── 六种政令（SPEC §2.13）：只验承办，不掷骰、不设协办、不写账本与额度 ── */
  {
    action: "加派",
    roles: {
      host: {
        task: "核定加派成数，行文地方征收",
        needPowerIds: ["pw_jj_hubu_zhengling"],
      },
      supervise: {
        task: "巡按稽查加派奉行与侵扰",
        needPowerIds: ["pw_jj_duchayuan_zhengling"],
      },
    },
  },
  {
    action: "蠲免",
    roles: {
      host: {
        task: "核定蠲免成数与年期，行文地方减免",
        needPowerIds: ["pw_jj_hubu_zhengling"],
      },
      supervise: {
        task: "巡按稽查蠲免是否到户",
        needPowerIds: ["pw_jj_duchayuan_zhengling"],
      },
    },
  },
  {
    action: "清丈",
    roles: {
      host: {
        task: "主持田亩清丈、隐田入册",
        needPowerIds: ["pw_jj_hubu_zhengling"],
      },
      supervise: {
        task: "巡按稽查清丈是否扰民及吏胥舞弊",
        needPowerIds: ["pw_jj_duchayuan_zhengling"],
      },
    },
  },
  {
    action: "开中",
    roles: {
      host: {
        task: "主持边方纳粮开中、盐引发放",
        needPowerIds: ["pw_jj_hubu_zhengling"],
      },
      supervise: {
        task: "巡按稽查开中盐粮与盐银出入",
        needPowerIds: ["pw_jj_duchayuan_zhengling"],
      },
    },
  },
  {
    action: "清勾",
    roles: {
      host: {
        task: "勾补逃军、清理军籍",
        needPowerIds: ["pw_jj_bingbu_qinggou"],
      },
      supervise: {
        task: "巡按稽查清勾兵额与扰累里甲",
        needPowerIds: ["pw_jj_duchayuan_zhengling"],
      },
    },
  },
  {
    action: "一条鞭",
    roles: {
      host: {
        task: "主持役银并入田亩、摊征核算",
        needPowerIds: ["pw_jj_hubu_zhengling"],
      },
      supervise: {
        task: "巡按稽查一条鞭摊派与士绅优免",
        needPowerIds: ["pw_jj_duchayuan_zhengling"],
      },
    },
  },
];

/**
 * 流程节点（SPEC §2.22）。
 *
 * - `review`（御览）由皇上本人确认，不属于任何岗位，故 `positionIds` 为空数组；
 *   装载预览时应显示为「御览：皇上亲览」，不派给任何人物；
 * - `handle`（承办）列可承办衙门，具体事项再由 `REQUIREMENTS` 的主办／协办校验；
 * - 拟旨／用印／传达分别引用独立权力，不用 `piao_posts` 顶替。
 */
export const FLOW_ROLES: FlowRoleRow[] = [
  {
    node: "draft",
    positionIds: [NEIGE.id],
    needPowerIds: ["pw_jj_neige_nizhi"],
  },
  {
    node: "review",
    positionIds: [],
  },
  {
    node: "seal",
    positionIds: [SILIJIAN.id],
    needPowerIds: ["pw_jj_silijian_yongyin"],
  },
  {
    node: "dispatch",
    positionIds: [SILIJIAN.id],
    needPowerIds: ["pw_jj_silijian_chuanda"],
  },
  {
    node: "handle",
    positionIds: [
      HUBU.id,
      LIBU_RENSHI.id,
      BINGBU.id,
      GONGBU.id,
      LIBU_LIDIAN.id,
      XINGBU.id,
      DUCHAYUAN.id,
      JINYIWEI.id,
      YUMAJIAN.id,
    ],
  },
];

/** 预设包总出口：装载操作（T04 切片三）按这个对象读取，避免三张表各取一次。 */
export const JIAJING_PRESET = {
  id: PRESET_ID,
  namespace: PRESET_NAMESPACE,
  positions: POSITION_REFS,
  powers: POWERS,
  requirements: REQUIREMENTS,
  flowRoles: FLOW_ROLES,
} as const;
