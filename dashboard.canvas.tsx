// 由 /workspace/xchao-sim-dev/tools/dashboard_data.py --tsx 自动生成；勿手改，改版式请改脚本里的模板。
import { useState, Page, Section, Grid, Text, Table, Rows, Properties, Bars, LineChart, Segmented, Callout, Status } from "grok/canvas";

type Num = number | null;
interface Tile { label: string; value: string; detail: string }
interface Prov { name: string; minxin: Num; tax: Num; grain: Num; pop: Num }
interface Soc { name: string; price: Num; liumin: Num; jianbing: Num; luan: Num; famine: Num; anger: Num; arrear: Num; collect: Num; pop: Num; grainHh: Num; minxinAbm: Num }
interface Matter { id: string; title: string; kind: string; who: string; progress: Num; rate: Num; due: Num; shi: Num; lv: Num; cost: Num; hits: string; onDone: string; pending: boolean }
interface Official { name: string; post: string; faction: string; loyalty: number; favor: number }
interface Fac { name: string; strength: number }
interface Pol { name: string; value: Num; left: string }
interface HPoint { turn: number; date: string; tc: number; minxin: number; beilu: number }
interface Month { label: string; tc: Num; minxin: Num; net: Num }
interface Dash {
  date: string; turn: number; diff: string; note: string; takenAt: string;
  tiles: Tile[]; provinces: Prov[]; social: Soc[]; households: Num; causes: string[];
  matters: Matter[]; pending: string[]; policies: Pol[]; abmOn: boolean; balanceOn: boolean;
  factions: Fac[]; officials: Official[]; army: string; history: HPoint[]; monthly: Month[];
}

const DATA: Dash = {
 "date": "嘉靖元年正月上旬",
 "turn": 0,
 "diff": "常例",
 "note": "数值均为暂定初始值，待10/25皇庄清单、10/28户部方案后重校",
 "takenAt": "2026-10-22 10:01 (UTC+8 上海)",
 "tiles": [
  {
   "label": "太仓",
   "value": "400.0 万两",
   "detail": "太仓粮 800 万石"
  },
  {
   "label": "内帑",
   "value": "150.0 万两",
   "detail": "皇庄：待10/25刘飞燕皇庄/皇店清单"
  },
  {
   "label": "民心",
   "value": "60",
   "detail": "北直隶60，浙江65，宣大50，其余诸省60"
  },
  {
   "label": "北虏",
   "value": "60",
   "detail": "宣大兵 12 万"
  },
  {
   "label": "倭寇",
   "value": "40",
   "detail": "浙江民心 65"
  },
  {
   "label": "党争",
   "value": "65",
   "detail": "内阁 65，司礼监 55"
  },
  {
   "label": "在办事项",
   "value": "6 件",
   "detail": "待圣裁 1 件"
  },
  {
   "label": "兵额",
   "value": "30.5 万",
   "detail": "空额 30%"
  }
 ],
 "provinces": [
  {
   "name": "北直隶",
   "minxin": 60.0,
   "tax": 40.0,
   "grain": 60.0,
   "pop": 450.0
  },
  {
   "name": "浙江",
   "minxin": 65.0,
   "tax": 55.0,
   "grain": 70.0,
   "pop": 520.0
  },
  {
   "name": "宣大",
   "minxin": 50.0,
   "tax": 5.0,
   "grain": 10.0,
   "pop": 120.0
  },
  {
   "name": "其余诸省",
   "minxin": 60.0,
   "tax": 250.0,
   "grain": 600.0,
   "pop": 4910.0
  }
 ],
 "social": [
  {
   "name": "北直隶",
   "price": 1.0,
   "liumin": 0.0,
   "jianbing": 44.0,
   "luan": 0.0,
   "famine": 0.0,
   "anger": 40.0,
   "arrear": 0.0,
   "collect": 0.93,
   "pop": 447.2,
   "grainHh": 6.47,
   "minxinAbm": 60.0
  },
  {
   "name": "浙江",
   "price": 1.0,
   "liumin": 0.0,
   "jianbing": 57.0,
   "luan": 0.0,
   "famine": 0.0,
   "anger": 35.0,
   "arrear": 0.0,
   "collect": 0.91,
   "pop": 517.3,
   "grainHh": 6.49,
   "minxinAbm": 65.0
  },
  {
   "name": "宣大",
   "price": 1.0,
   "liumin": 0.0,
   "jianbing": 18.0,
   "luan": 0.0,
   "famine": 0.0,
   "anger": 50.0,
   "arrear": 0.0,
   "collect": 0.92,
   "pop": 118.9,
   "grainHh": 6.41,
   "minxinAbm": 50.0
  }
 ],
 "households": 30000.0,
 "causes": [],
 "matters": [
  {
   "id": "E01",
   "title": "马价银案",
   "kind": "案件",
   "who": "温若兰",
   "progress": 0.0,
   "rate": 0.0,
   "due": 3.0,
   "shi": null,
   "lv": 14.0,
   "cost": null,
   "hits": "司礼监",
   "onDone": "",
   "pending": false
  },
  {
   "id": "E02",
   "title": "京畿皇庄侵占民田",
   "kind": "案件",
   "who": "温若兰",
   "progress": 0.0,
   "rate": 5.0,
   "due": 3.0,
   "shi": null,
   "lv": 14.0,
   "cost": null,
   "hits": "司礼监",
   "onDone": "min:北直隶+5",
   "pending": false
  },
  {
   "id": "E03",
   "title": "首辅案待圣裁",
   "kind": "待圣裁",
   "who": "皇上",
   "progress": 0.0,
   "rate": 0.0,
   "due": 1.0,
   "shi": null,
   "lv": 18.0,
   "cost": null,
   "hits": "内阁",
   "onDone": "fac:neige-8，loy:沈清漪-10，dang-5",
   "pending": true
  },
  {
   "id": "E04",
   "title": "宣府烽堠",
   "kind": "工程",
   "who": "秦惊鸿/陆璇玑",
   "progress": 20.0,
   "rate": 5.0,
   "due": 3.0,
   "shi": null,
   "lv": null,
   "cost": 30.0,
   "hits": "",
   "onDone": "beilu-8",
   "pending": false
  },
  {
   "id": "E05",
   "title": "新军马匹",
   "kind": "工程",
   "who": "刘飞燕",
   "progress": 0.0,
   "rate": 25.0,
   "due": 2.0,
   "shi": null,
   "lv": null,
   "cost": 15.0,
   "hits": "",
   "onDone": "army:newarmy+0.5",
   "pending": false
  },
  {
   "id": "E06",
   "title": "浙江民议新法试行",
   "kind": "新政",
   "who": "谢昭宁",
   "progress": 5.0,
   "rate": 3.0,
   "due": 36.0,
   "shi": null,
   "lv": null,
   "cost": null,
   "hits": "",
   "onDone": "min:浙江+5，tax:浙江+5",
   "pending": false
  }
 ],
 "pending": [
  "E03 首辅案待圣裁"
 ],
 "policies": [],
 "abmOn": true,
 "balanceOn": true,
 "factions": [
  {
   "name": "内阁",
   "strength": 65
  },
  {
   "name": "司礼监",
   "strength": 55
  },
  {
   "name": "都察院",
   "strength": 60
  },
  {
   "name": "锦衣卫",
   "strength": 50
  },
  {
   "name": "内廷",
   "strength": 55
  }
 ],
 "officials": [
  {
   "name": "沈清漪",
   "post": "首辅·内阁",
   "faction": "内阁",
   "loyalty": 55,
   "favor": 50
  },
  {
   "name": "谢昭宁",
   "post": "言官",
   "faction": "都察院",
   "loyalty": 60,
   "favor": 50
  },
  {
   "name": "魏芷凝",
   "post": "司礼监",
   "faction": "司礼监",
   "loyalty": 50,
   "favor": 60
  },
  {
   "name": "温若兰",
   "post": "都察院",
   "faction": "都察院",
   "loyalty": 80,
   "favor": 45
  },
  {
   "name": "萧寒烟",
   "post": "锦衣卫",
   "faction": "锦衣卫",
   "loyalty": 85,
   "favor": 50
  },
  {
   "name": "刘飞燕",
   "post": "御马监",
   "faction": "司礼监",
   "loyalty": 65,
   "favor": 55
  }
 ],
 "army": "京营8，宣大12，蓟镇10，新军0.5（空额30%）",
 "history": [
  {
   "turn": 0,
   "date": "嘉靖元年正月上旬",
   "tc": 400.0,
   "minxin": 60,
   "beilu": 60
  }
 ],
 "monthly": []
};

const f = (v: Num, d: number = 0, unit: string = ""): string => (v === null ? "—" : v.toFixed(d) + unit);
const thin = (i: number, n: number): boolean => n <= 8 || i === 0 || i === n - 1 || i % Math.ceil(n / 5) === 0;

export default function App() {
  const D = DATA;
  const [socView, setSocView] = useState<string>("民生");
  const hasRebel = D.matters.some((m: Matter) => m.shi !== null);
  const H = D.history;
  const hp = (key: "tc" | "minxin" | "beilu") => H.map((p: HPoint, i: number) => ({ label: thin(i, H.length) ? "R" + p.turn : "", value: p[key] }));
  const tcMax = Math.ceil(Math.max(...H.map((p: HPoint) => p.tc), 1) * 1.2 / 50) * 50;
  const matterCols = ["编号", "事项", "类别", "主办", "进度", "每旬", "余旬", "难度/所需", "牵涉"].concat(hasRebel ? ["势"] : []);
  const matterRows = D.matters.map((m: Matter) => {
    const row: (string | { text: string; tone?: "success" | "warning" | "danger" })[] = [
      m.id, m.title, m.pending ? { text: m.kind, tone: "warning" } : m.kind, m.who, f(m.progress, 0, "%"), f(m.rate, 0, "%"),
      m.due === null ? "—" : m.due < 0 ? { text: "逾期" + (-m.due) + "旬", tone: "danger" } : m.due + "旬",
      m.lv !== null ? "DC" + m.lv : m.cost !== null ? m.cost + "万两" : "—", m.hits || "—"];
    if (hasRebel) row.push(f(m.shi));
    return row;
  });
  return (
    <Page title="X朝国势面板" width="wide"
      summary={D.date + " · 第" + D.turn + "回合 · 难度" + D.diff + "。太仓、民心、边患与在办事项一览。"}>
      <Section heading="国势要目">
        <Grid columns={4}>
          {D.tiles.map((t: Tile) => (
            <Section key={t.label} heading={t.label}>
              <Text>{t.value}</Text>
              <Text>{t.detail}</Text>
            </Section>
          ))}
        </Grid>
      </Section>

      {H.length >= 2 ? (
        <Section heading="走势" caption={"按回合（旬），R" + H[0].turn + " 至 R" + H[H.length - 1].turn}>
          <Grid columns={3}>
            <Section heading="太仓（万两）"><LineChart points={hp("tc")} ceiling={tcMax} floor={0} legend={false} /></Section>
            <Section heading="民心"><LineChart points={hp("minxin")} ceiling={100} floor={0} legend={false} /></Section>
            <Section heading="北虏"><LineChart points={hp("beilu")} ceiling={100} floor={0} legend={false} /></Section>
          </Grid>
        </Section>
      ) : null}

      <Section heading="诸省民心与赋役" caption="税银万两，粮万石，人口万口">
        <Table columns={["省", "民心", "税", "粮", "人口"]}
          rows={D.provinces.map((p: Prov) => [p.name, f(p.minxin), f(p.tax), f(p.grain), f(p.pop)])} />
      </Section>

      {D.social.length > 0 ? (
        <Section heading="社会模拟（ABM）三省" caption={"户级模拟 " + f(D.households) + " 户；粮价为相对初值的指数"}
          actions={<Segmented options={["民生", "赋役"]} value={socView} onChange={(v: string) => setSocView(v)} />}>
          {socView === "民生" ? (
            <Table columns={["省", "粮价", "流民", "兼并", "从乱", "饥民", "不满"]}
              rows={D.social.map((s: Soc) => [s.name, f(s.price, 2), f(s.liumin, 1, "%"), f(s.jianbing, 0, "%"), f(s.luan, 1, "万口"), f(s.famine, 1, "%"), f(s.anger, 0)])} />
          ) : (
            <Table columns={["省", "ABM民心", "实征率", "欠赋", "人口", "户均存粮"]}
              rows={D.social.map((s: Soc) => [s.name, f(s.minxinAbm, 0), f(s.collect === null ? null : s.collect * 100, 0, "%"), f(s.arrear, 1, "万两"), f(s.pop, 1, "万口"), f(s.grainHh, 2, "石")])} />
          )}
          {D.causes.length > 0 ? <Rows rows={D.causes.map((c: string, i: number) => ({ lead: "主因" + (i + 1), title: c }))} /> : null}
        </Section>
      ) : null}

      <Section heading="在办事项" caption="进度为百分比；每旬为自然进度；余旬为距期限的旬数">
        <Table columns={matterCols} rows={matterRows} />
      </Section>

      {D.pending.length > 0 ? (
        <Section heading="待圣裁">
          <Rows rows={D.pending.map((p: string) => ({ title: p, status: { label: "待裁", tone: "warning" as const } }))} />
        </Section>
      ) : null}

      <Section heading="政令与试验层">
        {D.policies.length > 0 ? (
          <Table columns={["政令", "取值", "期限"]} rows={D.policies.map((p: Pol) => [p.name, f(p.value, 2), p.left])} />
        ) : null}
        <Properties items={[
          { label: "在行政令", value: D.policies.length > 0 ? D.policies.length + " 项" : "无" },
          { label: "社会模拟（ABM）", value: <Status tone={D.abmOn ? "success" : "neutral"}>{D.abmOn ? "开" : "关"}</Status> },
          { label: "平衡规则", value: <Status tone={D.balanceOn ? "success" : "neutral"}>{D.balanceOn ? "开" : "关"}</Status> },
          { label: "兵（万人）", value: D.army },
        ]} />
      </Section>

      <Grid columns={2}>
        <Section heading="诸派势力">
          <Bars bars={[...D.factions].sort((a: Fac, b: Fac) => b.strength - a.strength).map((x: Fac) => ({ label: x.name, value: x.strength, display: String(x.strength) }))} emphasis="none" />
        </Section>
        <Section heading="臣僚忠诚与好感">
          <Table columns={["姓名", "职司", "派系", "忠诚", "好感"]}
            rows={D.officials.map((o: Official) => [o.name, o.post, o.faction, String(o.loyalty), String(o.favor)])} />
        </Section>
      </Grid>

      {D.monthly.length > 0 ? (
        <Section heading="月账">
          <Table columns={["月", "净入（万两）", "太仓（万两）", "民心"]} rows={D.monthly.map((m: Month) => [m.label, f(m.net, 1), f(m.tc, 1), f(m.minxin)])} />
        </Section>
      ) : null}

      {D.note ? <Callout tone="info">{D.note}</Callout> : null}
      <Text>{"数据取于 " + D.takenAt + "，第" + D.turn + "回合（" + D.date + "），源自 /workspace/xchao-sim 只读副本。"}</Text>
    </Page>
  );
}
