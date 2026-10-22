// 由 /workspace/xchao-sim-dev/tools/fund_dashboard_data.py --tsx 自动生成；勿手改，改版式请改脚本里的模板。
import { useState, Page, Section, Grid, Text, Table, Rows, Segmented, Callout, LineChart } from "grok/canvas";

interface Tile { label: string; value: string; detail: string }
interface Person { name: string; role: string; duty: string; src: string }
interface Estate { prov: string; hh: number; land: number; share: number; tenantHh: number; tenantKou: number }
interface Charter { who: string; domain: string; item: string }
interface Mile { label: string; who: string; text: string; state: string }
interface Pend { who: string; text: string; since: string }
interface Matter { id: string; title: string; who: string; progress: number; due: number }
interface Clause { who: string; field: string; text: string; updated: string }
interface Ruling { date: string; text: string }
interface NtPoint { turn: number; nt: number }
interface Fund {
  takenAt: string; turn: number; date: string; summary: string; tiles: Tile[]; people: Person[];
  estates: Estate[]; e02Frac: number | null; charter: Charter[]; timeline: Mile[]; pending: Pend[];
  matters: Matter[]; clauses: Clause[]; ntHistory: NtPoint[]; sources: string[]; missing: string[]; huangchan: string; rulings: Ruling[];
}

const DATA: Fund = {
 "takenAt": "2026-10-22 10:14 (UTC+8 上海)",
 "turn": 0,
 "date": "嘉靖元年正月上旬",
 "summary": "内帑皇产总会（皇家基金会）：内帑 150.0 万两（模拟值），资产总表：待10/25刘飞燕皇庄/皇店清单。下面是班子分工、章程、日程和模拟里的庄田估算。",
 "tiles": [
  {
   "label": "内帑",
   "value": "150.0 万两",
   "detail": "暂定初值，暂无进项（rules.md）"
  },
  {
   "label": "庄田实田（三省模拟）",
   "value": "216.9 万亩",
   "detail": "北直隶 142.9 万亩，占 8.0%"
  },
  {
   "label": "庄田佃户（三省模拟）",
   "value": "107,548 户",
   "detail": "约 53.7 万口"
  },
  {
   "label": "下一节点",
   "value": "10/22（今日）",
   "detail": "温婉宁明日到总会报到，先熟悉业务（不碰银子，用人公开挑选）"
  },
  {
   "label": "内廷势力",
   "value": "55",
   "detail": "苏婉诗、陆清晏、沈知微同属内廷一系"
  },
  {
   "label": "章程条目",
   "value": "15 条",
   "detail": "10/20 御前会议所议，另御批 2 条：全部赞同"
  },
  {
   "label": "待定事项",
   "value": "1 件",
   "detail": "首次查账定在哪个月"
  }
 ],
 "people": [
  {
   "name": "苏婉诗",
   "role": "总裁",
   "duty": "统领总会；资产总表与章程呈御览",
   "src": "沈清漪.md（10/18 旨：苏贵妃复出任总裁）；sim.py 名册「贵妃·总会」"
  },
  {
   "name": "沈知微",
   "role": "COO",
   "duty": "招租、卖股、草料招标",
   "src": "章程素材（铺面底租+分成、招租卖股张榜）；sim.py 名册「内廷」"
  },
  {
   "name": "陆清晏",
   "role": "CFO",
   "duty": "银库、账册、预算、分红、季报",
   "src": "章程素材（储备银、盈余三分、双钥双签）；顾惜珠.md（总会账以淑妃账册为准）"
  },
  {
   "name": "林知夏",
   "role": "CIO",
   "duty": "购地、置产",
   "src": "章程素材（码头竞拍地建货栈仓房）"
  },
  {
   "name": "温婉宁",
   "role": "总人力资源官",
   "duty": "用人公开挑选，不碰银子",
   "src": "苏婉诗.md（皇上已准）"
  },
  {
   "name": "魏芷凝",
   "role": "皇上助理",
   "duty": "沈清漪 10/18 所记总会架构",
   "src": "沈清漪.md"
  }
 ],
 "estates": [
  {
   "prov": "北直隶",
   "hh": 3488,
   "land": 142.9,
   "share": 8.0,
   "tenantHh": 65547,
   "tenantKou": 32.4
  },
  {
   "prov": "浙江",
   "hh": 1453,
   "land": 37.0,
   "share": 3.3,
   "tenantHh": 27541,
   "tenantKou": 13.8
  },
  {
   "prov": "宣大",
   "hh": 1308,
   "land": 37.0,
   "share": 5.9,
   "tenantHh": 14460,
   "tenantKou": 7.5
  }
 ],
 "e02Frac": 0.3,
 "charter": [
  {
   "who": "皇上旨",
   "domain": "投资方针",
   "item": "民生/长远行业与外廷合投"
  },
  {
   "who": "皇上旨",
   "domain": "投资方针",
   "item": "科技前瞻投资，成果产权归总会，优惠授权民间"
  },
  {
   "who": "苏婉诗",
   "domain": "公示与民生",
   "item": "每季大账张榜公示"
  },
  {
   "who": "苏婉诗",
   "domain": "公示与民生",
   "item": "匠人学堂"
  },
  {
   "who": "苏婉诗",
   "domain": "公示与民生",
   "item": "京城及要州平价粮铺"
  },
  {
   "who": "魏芷凝",
   "domain": "印务招商",
   "item": "新技刻图说廉价发行（印务应公开招商，经厂与民间书坊同竞）"
  },
  {
   "who": "沈知微",
   "domain": "招租与卖股",
   "item": "铺面\"底租+分成\"，守信老商户优先续租"
  },
  {
   "who": "沈知微",
   "domain": "招租与卖股",
   "item": "招租卖股一律张榜"
  },
  {
   "who": "陆清晏",
   "domain": "银库、预算与分红",
   "item": "常平储备银"
  },
  {
   "who": "陆清晏",
   "domain": "银库、预算与分红",
   "item": "年度盈余三分（内帑/再投资/储备）"
  },
  {
   "who": "陆清晏",
   "domain": "银库、预算与分红",
   "item": "银库双钥双签，大额贵妃加签"
  },
  {
   "who": "林知夏",
   "domain": "购置与仓储",
   "item": "运河码头竞拍地建货栈仓房招租"
  },
  {
   "who": "林知夏",
   "domain": "购置与仓储",
   "item": "丰年收粮荒年平价出"
  },
  {
   "who": "刘飞燕",
   "domain": "皇庄佃租与查账",
   "item": "皇庄佃租张榜、佃户可直诉贵妃"
  },
  {
   "who": "刘飞燕",
   "domain": "皇庄佃租与查账",
   "item": "合投账年审请户部派员同查"
  },
  {
   "who": "皇上批",
   "domain": "御批",
   "item": "以上全部赞同"
  },
  {
   "who": "皇上批",
   "domain": "御批",
   "item": "印书按贵妃所议公开招商"
  }
 ],
 "timeline": [
  {
   "label": "10/22",
   "who": "苏婉诗",
   "text": "温婉宁明日到总会报到，先熟悉业务（不碰银子，用人公开挑选）",
   "state": "今日"
  },
  {
   "label": "10/25",
   "who": "刘飞燕",
   "text": "25日交皇庄草场清单",
   "state": "未到"
  },
  {
   "label": "10/25",
   "who": "沈清漪",
   "text": "魏芷凝代为向刘飞燕传话，御马监的皇庄、皇店清单10/25前报上",
   "state": "未到"
  },
  {
   "label": "10/25",
   "who": "沈清漪",
   "text": "10/25各衙门产业清单",
   "state": "未到"
  },
  {
   "label": "10/25",
   "who": "苏婉诗",
   "text": "10月25日清单到后，汇总资产总表和章程呈皇上御览",
   "state": "未到"
  },
  {
   "label": "10/25",
   "who": "顾惜珠",
   "text": "10/25收内廷经营清单",
   "state": "未到"
  },
  {
   "label": "10/28",
   "who": "沈清漪",
   "text": "章程并入10/28方案",
   "state": "未到"
  },
  {
   "label": "年底",
   "who": "刘飞燕",
   "text": "年底查总会合投账请户部派人同看",
   "state": "未到"
  }
 ],
 "pending": [
  {
   "who": "刘飞燕",
   "text": "首次查账定在哪个月",
   "since": "10/20"
  }
 ],
 "matters": [
  {
   "id": "E02",
   "title": "京畿皇庄侵占民田",
   "who": "温若兰",
   "progress": 0,
   "due": 3
  }
 ],
 "clauses": [
  {
   "who": "刘飞燕",
   "field": "在办事项",
   "text": "皇上准了奴婢两条：皇庄佃户租额张榜、佃户可直递贵妃",
   "updated": "10/20"
  },
  {
   "who": "刘飞燕",
   "field": "在办事项",
   "text": "年底查总会合投账请户部派人同看",
   "updated": "10/20"
  },
  {
   "who": "刘飞燕",
   "field": "在办事项",
   "text": "25日交皇庄草场清单",
   "updated": "10/20"
  },
  {
   "who": "总览",
   "field": "温若兰",
   "text": "转查京畿皇庄侵占民田",
   "updated": "10/17"
  },
  {
   "who": "林婉清",
   "field": "进展",
   "text": "皇上已批，总会人选由总会内部定夺，其余各条照准",
   "updated": "10/20"
  },
  {
   "who": "沈清漪",
   "field": "新旨",
   "text": "皇产总会，皇上任董事会主席，苏贵妃复出任总裁，魏芷凝仍任皇上助理",
   "updated": "10/18"
  },
  {
   "who": "沈清漪",
   "field": "新旨",
   "text": "章程并入10/28方案",
   "updated": "10/18"
  },
  {
   "who": "沈清漪",
   "field": "进展",
   "text": "魏芷凝代为向刘飞燕传话，御马监的皇庄、皇店清单10/25前报上",
   "updated": "10/18"
  },
  {
   "who": "沈清漪",
   "field": "下一步",
   "text": "10/25各衙门产业清单",
   "updated": "10/18"
  },
  {
   "who": "温若兰",
   "field": "在办",
   "text": "二、严查京畿皇庄管庄内官侵占民田",
   "updated": "10/17"
  },
  {
   "who": "温若兰",
   "field": "进展",
   "text": "皇庄案正在调取地契和佃户名册",
   "updated": "10/17"
  },
  {
   "who": "苏婉诗",
   "field": "在办事项",
   "text": "内帑皇产总会章程",
   "updated": "10/21"
  },
  {
   "who": "苏婉诗",
   "field": "在办事项",
   "text": "皇上已准温婉宁任总人力资源官",
   "updated": "10/21"
  },
  {
   "who": "苏婉诗",
   "field": "进展",
   "text": "温婉宁明日到总会报到，先熟悉业务（不碰银子，用人公开挑选）",
   "updated": "10/21"
  },
  {
   "who": "苏婉诗",
   "field": "下一步",
   "text": "10月25日清单到后，汇总资产总表和章程呈皇上御览",
   "updated": "10/21"
  },
  {
   "who": "顾惜珠",
   "field": "在办",
   "text": "10/25收内廷经营清单",
   "updated": "10/20"
  },
  {
   "who": "顾惜珠",
   "field": "进展",
   "text": "周奏获御批准——平价粮铺、常平储备银由内帑和总会盈余出，不动太仓",
   "updated": "10/20"
  },
  {
   "who": "顾惜珠",
   "field": "进展",
   "text": "总会账以淑妃账册为准，户部不派协理",
   "updated": "10/20"
  }
 ],
 "ntHistory": [
  {
   "turn": 0,
   "nt": 150.0
  }
 ],
 "sources": [
  "/workspace/xchao-status/（刘飞燕.md、总会-章程素材-20261020.md、总览.md、林婉清.md、沈清漪.md、温若兰.md、苏婉诗.md、顾惜珠.md）",
  "/workspace/xchao-sim/world.json",
  "/workspace/xchao-sim/abm_state.npz"
 ],
 "missing": [
  "资产总表/皇庄皇店清单：world.json huangchan 仍为「待10/25刘飞燕皇庄/皇店清单」",
  "招租合同、租户名单、租金数额：无",
  "卖股数额与认购人：无",
  "购置项目与在谈清单（林知夏）：无文件",
  "预算、分红、季报数字：无（只有规矩：盈余三分、季报张榜）",
  "陆清晏、沈知微、林知夏 无各自状态文件"
 ],
 "huangchan": "待10/25刘飞燕皇庄/皇店清单",
 "rulings": [
  {
   "date": "10/22",
   "text": "户部不共管总会账；只有双方合投的账可以互查。沈清漪 10/18 所记「户部协理管账」作废。"
  },
  {
   "date": "10/22",
   "text": "年度盈余三分：内帑 4、再投资 4、储备 2，按年分红。"
  },
  {
   "date": "10/22",
   "text": "内帑注资总会不算「动内帑」，内廷势力不扣。"
  },
  {
   "date": "10/22",
   "text": "大额支出贵妃加签门槛：5 万两。"
  },
  {
   "date": "10/22",
   "text": "林知夏、温婉宁入名册；10/25 清单到前不挂暂定皇庄。"
  },
  {
   "date": "10/22",
   "text": "以上比例与门槛，日后按董事会决议调整。"
  }
 ]
};

export default function App() {
  const D = DATA;
  const domains = ["全部"].concat(Array.from(new Set(D.charter.map((c: Charter) => c.domain))));
  const [dom, setDom] = useState<string>("全部");
  const shown = D.charter.filter((c: Charter) => dom === "全部" || c.domain === dom);
  const tone = (s: string): "success" | "warning" | undefined => (s === "未到" || s === "今日" ? "warning" : undefined);
  return (
    <Page title="皇家基金会面板" width="wide" summary={D.summary}>
      <Section heading="要目">
        <Grid columns={4}>
          {D.tiles.map((t: Tile) => (
            <Section key={t.label} heading={t.label}>
              <Text>{t.value}</Text>
              <Text>{t.detail}</Text>
            </Section>
          ))}
        </Grid>
      </Section>

      {D.rulings.length > 0 ? (
        <Section heading="定规（皇上圣裁，日后按董事会决议调整）">
          <Table columns={["日期", "规矩"]} rows={D.rulings.map((r: Ruling) => [r.date, r.text])} />
        </Section>
      ) : null}

      {D.ntHistory.length >= 2 ? (
        <Section heading="内帑走势（万两）">
          <LineChart points={D.ntHistory.map((p: NtPoint) => ({ label: "R" + p.turn, value: p.nt }))}
            ceiling={Math.ceil(Math.max(...D.ntHistory.map((p: NtPoint) => p.nt)) * 1.2 / 50) * 50} floor={0} legend={false} />
        </Section>
      ) : null}

      <Section heading="班子与分工">
        <Table columns={["姓名", "职务", "分管", "文件依据"]} rows={D.people.map((p: Person) => [p.name, p.role, p.duty, p.src])} />
      </Section>

      {D.estates.length > 0 ? (
        <Section heading="庄田与佃户（社会模拟三省）" caption="X朝社会模拟的户级估算，田单位万亩；不是 10/25 的正式清单">
          <Table columns={["省", "庄田主户", "实田", "占全省实田", "所辖佃户", "佃户人口"]}
            rows={D.estates.map((e: Estate) => [e.prov, e.hh.toLocaleString(), e.land.toFixed(1) + "万亩", e.share.toFixed(1) + "%", e.tenantHh.toLocaleString() + "户", e.tenantKou.toFixed(1) + "万口"])} />
          {D.e02Frac !== null ? <Text>{"在办 E02 京畿皇庄侵占民田一旦办成，北直隶庄田约 " + Math.round(D.e02Frac * 100) + "% 的佃种田退给佃户，佃户转为自耕农。"}</Text> : null}
        </Section>
      ) : null}

      {D.pending.length > 0 ? (
        <Section heading="等皇上定夺">
          <Rows rows={D.pending.map((p: Pend) => ({ lead: p.who, title: p.text, meta: "自 " + p.since, status: { label: "待定", tone: "warning" as const } }))} />
        </Section>
      ) : null}

      {D.timeline.length > 0 ? (
        <Section heading="日程与节点" caption="从各状态文件中带日期的条目摘出；「已过」只表示日期已过，不代表已办完">
          <Table columns={["日期", "事项", "相关", "状态"]}
            rows={D.timeline.map((m: Mile) => [m.label, m.text, m.who, tone(m.state) ? { text: m.state, tone: "warning" as const } : m.state])} />
        </Section>
      ) : null}

      {D.charter.length > 0 ? (
        <Section heading="章程要点（10/20 御前经营会议，皇上全部赞同）"
          actions={<Segmented options={domains} value={dom} onChange={(v: string) => setDom(v)} />}>
          <Table columns={["提议", "门类", "条目"]} rows={shown.map((c: Charter) => [c.who, c.domain, c.item])} />
        </Section>
      ) : null}

      {D.matters.length > 0 ? (
        <Section heading="X朝模拟中的相关事项">
          <Table columns={["编号", "事项", "主办", "进度", "余旬"]}
            rows={D.matters.map((m: Matter) => [m.id, m.title, m.who, m.progress + "%", m.due + "旬"])} />
        </Section>
      ) : null}

      {D.clauses.length > 0 ? (
        <Section heading="各方动态" caption="状态文件里提到总会、皇庄、内帑等的原句" collapsible={true} defaultOpen={false}>
          <Table columns={["出自", "栏目", "原句", "更新"]} rows={D.clauses.map((c: Clause) => [c.who, c.field || "—", c.text, c.updated])} />
        </Section>
      ) : null}

      {D.missing.length > 0 ? (
        <Callout tone="info" lead="尚无数据">{D.missing.join("；") + "。"}</Callout>
      ) : null}
      <Text>{"数据取于 " + D.takenAt + "；X朝模拟第" + D.turn + "回合（" + D.date + "）。来源：" + D.sources.join("、") + "。"}</Text>
    </Page>
  );
}
