#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""皇家基金会（内帑皇产总会）面板数据提取（只读）。

数据源（全部只读，别的 bot 在维护）：
  /workspace/xchao-status/*.md   诸臣状态文件、总会章程素材（苏婉诗.md、总会-章程素材-*.md 等）
  /workspace/xchao-sim/           world.json（内帑 nt、huangchan、在办 E02 皇庄案、内廷势力）、
                                  abm_state.npz（社会模拟里的庄田主田产与佃户）
先复制到 /tmp/xchao-fund/，只在副本上读；复制中途源文件变动则重抄。

用法：
  python3 tools/fund_dashboard_data.py                  # JSON 打到 stdout
  python3 tools/fund_dashboard_data.py -o /tmp/fund.json
  python3 tools/fund_dashboard_data.py --tsx /workspace/xchao-sim-dev/fund_dashboard.canvas.tsx
"""
import argparse, datetime, glob, hashlib, json, os, re, shutil, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import dashboard_data as dd  # 复用 stable_copy / load_mod（同为只读）

STATUS = "/workspace/xchao-status"
SIM = "/workspace/xchao-sim"
COPY = "/tmp/xchao-fund"
TZ = dd.TZ
YEAR = 2026

# 人员：职务/分管来自皇上（用户）口述；「出处」列注明哪些在文件里有据
PEOPLE = [
    {"name": "苏婉诗", "role": "总裁", "duty": "统领总会；资产总表与章程呈御览", "src": "沈清漪.md（10/18 旨：苏贵妃复出任总裁）；sim.py 名册「贵妃·总会」"},
    {"name": "沈知微", "role": "COO", "duty": "招租、卖股、草料招标", "src": "章程素材（铺面底租+分成、招租卖股张榜）；sim.py 名册「内廷」"},
    {"name": "陆清晏", "role": "CFO", "duty": "银库、账册、预算、分红、季报", "src": "章程素材（储备银、盈余三分、双钥双签）；顾惜珠.md（总会账以淑妃账册为准）"},
    {"name": "林知夏", "role": "CIO", "duty": "购地、置产", "src": "章程素材（码头竞拍地建货栈仓房）"},
    {"name": "温婉宁", "role": "总人力资源官", "duty": "用人公开挑选，不碰银子", "src": "苏婉诗.md（皇上已准）"},
    {"name": "魏芷凝", "role": "皇上助理", "duty": "沈清漪 10/18 所记总会架构", "src": "沈清漪.md"},
]
DOMAIN = {"沈知微": "招租与卖股", "陆清晏": "银库、预算与分红", "林知夏": "购置与仓储", "苏婉诗": "公示与民生",
          "刘飞燕": "皇庄佃租与查账", "魏芷凝": "印务招商", "皇上旨": "投资方针", "皇上批": "御批"}
KEY = re.compile(r"总会|内帑|皇庄|皇店|皇产|招租|卖股|分红|产业清单|经营清单|章程并入|合投|淑妃|贵妃|常平|粮铺|温婉宁|草场|户部协理|不派协理|年审|董事会|资产总表")
DATE = re.compile(r"(\d{1,2})[月/](\d{1,2})日?|(\d{1,2})月底|年底|明日|明天|(\d{4})-(\d{2})-(\d{2})|(?<![\d/月])(\d{1,2})日")


def _sig(d):
    out = []
    for p in sorted(glob.glob(os.path.join(d, "*.md"))):
        st = os.stat(p)
        out.append((os.path.basename(p), st.st_size, st.st_mtime_ns, hashlib.sha1(open(p, "rb").read()).hexdigest()))
    return out


def copy_status(src, dst, tries=6):
    for i in range(tries):
        a = _sig(src)
        if os.path.exists(dst): shutil.rmtree(dst)
        os.makedirs(dst)
        for f in glob.glob(os.path.join(src, "*.md")): shutil.copy2(f, dst)
        if _sig(src) == a: return
        time.sleep(1 + i)
    raise SystemExit("状态目录持续变动，稍后再试")


def updated_at(text, path):
    m = re.search(r"(?:更新时间|更新)[：:]\s*(\d{4}-)?(\d{1,2})[-/](\d{1,2})\s+(\d{1,2}:\d{2})", text)
    if m: return datetime.datetime(YEAR, int(m.group(2)), int(m.group(3)), *map(int, m.group(4).split(":")), tzinfo=TZ)
    m = re.search(r"(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})", text)
    if m: return datetime.datetime(*map(int, m.groups()), tzinfo=TZ)
    m = re.search(r"(\d{4})(\d{2})(\d{2})", os.path.basename(path))
    if m: return datetime.datetime(*map(int, m.groups()), tzinfo=TZ)
    return datetime.datetime.fromtimestamp(os.path.getmtime(path), TZ)


def clause_dates(c, base):
    out = []
    for m in DATE.finditer(c):
        g = m.groups()
        if g[0]: d = datetime.date(YEAR, int(g[0]), int(g[1])); lab = "%d/%d" % (d.month, d.day)
        elif g[2]: mo = int(g[2]); d = datetime.date(YEAR, mo, 30 if mo in (4, 6, 9, 11) else 28 if mo == 2 else 31); lab = "%d月底" % mo
        elif m.group(0) == "年底": d = datetime.date(YEAR, 12, 31); lab = "年底"
        elif m.group(0) in ("明日", "明天"): d = (base + datetime.timedelta(days=1)).date(); lab = "%d/%d" % (d.month, d.day)
        elif g[3]: d = datetime.date(int(g[3]), int(g[4]), int(g[5])); lab = "%d/%d" % (d.month, d.day)
        else:  # 只写「25日」：取文件更新当月；若已早于更新日则算下月
            mo = base.month + (1 if int(g[6]) < base.day else 0)
            d = datetime.date(YEAR + (mo > 12), (mo - 1) % 12 + 1, int(g[6])); lab = "%d/%d" % (d.month, d.day)
        out.append((d, lab))
    return out


def scan_status(copy):
    files, clauses, timeline, charter, pending = [], [], [], [], []
    today = datetime.datetime.now(TZ).date()
    for p in sorted(glob.glob(os.path.join(copy, "*.md"))):
        name = os.path.basename(p); text = open(p, encoding="utf-8").read()
        if not KEY.search(text): continue
        up = updated_at(text, p); who = name.split(".")[0].split("-")[0]
        files.append({"file": name, "updated": up.strftime("%Y-%m-%d %H:%M")})
        if name.startswith("总会-章程素材"):
            m = re.search(r"（(\d{4}-\d{2}-\d{2})\s*([^，,）]+)", text)
            for ln in text.splitlines():
                mm = re.match(r"-\s*([^：:]+)[：:]\s*(.+)$", ln.strip())
                if mm:
                    for item in re.split(r"[；;]", mm.group(2)):
                        if item.strip():
                            charter.append({"who": mm.group(1), "domain": DOMAIN.get(mm.group(1), "其他"), "item": item.strip().strip("。")})
            continue
        for ln in text.splitlines():
            ln = ln.strip().lstrip("-# ").strip()
            field = None
            fm = re.match(r"(在办事项|在办|进展|在等皇上|待皇上|下一步|新旨|[^：:]{2,4})[：:](.*)$", ln)
            body = fm.group(2) if fm else ln
            if fm: field = fm.group(1)
            parts = []
            for c in re.split(r"[；;。]|另：", body):
                c = c.strip(" ，,：:")
                subs = [x.strip() for x in re.split(r"[，,]", c)]
                if len([x for x in subs if DATE.search(x)]) > 1: parts += subs   # 一句多日期：拆开各算
                else: parts.append(c)
            for c in parts:
                if not c or not KEY.search(c): continue
                clauses.append({"who": who, "file": name, "field": field or "", "text": c, "updated": up.strftime("%m/%d")})
                for d, lab in clause_dates(c, up):
                    timeline.append({"date": d.isoformat(), "label": lab, "who": who, "text": c,
                                     "state": "已过" if d < today else ("今日" if d == today else "未到")})
                if field in ("在等皇上", "待皇上") and c not in ("无",):
                    pending.append({"who": who, "text": c, "since": up.strftime("%m/%d")})
            if field in ("在等皇上", "待皇上"):   # 整行若与总会相关但被切碎，上面已收；另收显式「首次查账」类
                pass
    # 待圣裁：等皇上字段里与总会/皇庄/查账相关的
    for p in sorted(glob.glob(os.path.join(copy, "*.md"))):
        text = open(p, encoding="utf-8").read(); who = os.path.basename(p).split(".")[0]
        m = re.search(r"(?:在等皇上|待皇上)[：:](.*)", text)
        if m and m.group(1).strip() not in ("无", ""):
            for c in re.split(r"[；;。]", m.group(1)):
                c = c.strip()
                if c and (KEY.search(c) or "查账" in c) and not any(x["text"] == c for x in pending):
                    pending.append({"who": who, "text": c, "since": updated_at(text, p).strftime("%m/%d")})
    timeline.sort(key=lambda x: x["date"])
    seen, tl = set(), []
    for t in timeline:
        k = (t["date"], t["text"])
        if k not in seen: seen.add(k); tl.append(t)
    return files, clauses, tl, charter, pending


def estates(copy, w):
    """社会模拟里的庄田主（北直隶即皇庄，E02 退田即针对它）：户数、实田、占比、所辖佃户。"""
    ss = dd.load_mod("socsim_f", os.path.join(copy, "socsim.py"))
    import numpy as np
    S = ss.load(os.path.join(copy, "abm_state.npz"), w)
    h = S["h"]; p = h["prov"].astype(np.int64); k = h["kind"]; wt = h["wt"].astype(float)
    lr = h["land_real"].astype(float) * wt; ZH = ss.ZHUANG
    lord = h["landlord"].astype(np.int64); n = len(k)
    lord_zh = (lord >= 0) & (lord < n) & (k[np.clip(lord, 0, n - 1)] == ZH) & (k == ss.DIAN)
    kou = h["kou"].astype(float) * wt
    rows = []
    for i, name in enumerate(ss.PROVS3):
        m = (p == i)
        tot = lr[m].sum()
        z = m & (k == ZH)
        rows.append({"prov": name, "hh": round(float(wt[z].sum())), "land_wanmu": round(float(lr[z].sum()) / 1e4, 1),
                     "share_pct": round(float(lr[z].sum() / tot * 100) if tot else 0, 1),
                     "tenant_hh": round(float(wt[m & lord_zh].sum())), "tenant_wankou": round(float(kou[m & lord_zh].sum()) / 1e4, 1)})
    return {"rows": rows, "e02_frac": float(ss.par("e02_frac")) if "e02_frac" in ss.PARAM else None}


# 皇上直接定的规矩（2026-10-22）；以后改动以董事会决议为准，改这里即可。
RULINGS = [
    {"date": "10/22", "text": "户部不共管总会账；只有双方合投的账可以互查。沈清漪 10/18 所记「户部协理管账」作废。"},
    {"date": "10/22", "text": "年度盈余三分：内帑 4、再投资 4、储备 2，按年分红。"},
    {"date": "10/22", "text": "内帑注资总会不算「动内帑」，内廷势力不扣。"},
    {"date": "10/22", "text": "大额支出贵妃加签门槛：5 万两。"},
    {"date": "10/22", "text": "林知夏、温婉宁入名册；10/25 清单到前不挂暂定皇庄。"},
    {"date": "10/22", "text": "以上比例与门槛，日后按董事会决议调整。"},
]
SUPERSEDED = ("户部协理",)


def people_of(w):
    """总会班子：存档有 roster（Z0）就取 org=总会 的人（职务=分管）；否则退回 PEOPLE 常量。魏芷凝（皇上助理）照 PEOPLE 附上。"""
    if "roster" not in w: return PEOPLE
    dflt = {p["name"]: p for p in PEOPLE}
    out = [{"name": r["name"], "role": (r.get("fen") or r["post"]).split("·")[0], "duty": dflt.get(r["name"], {}).get("duty") or r.get("fen") or r["post"],
            "src": "world.json roster（%s）" % r.get("by", "")} for r in w["roster"] if r.get("org") == "总会"]
    if not any(p["name"] == "魏芷凝" for p in out) and any(r["name"] == "魏芷凝" for r in w["roster"]): out.append(dflt["魏芷凝"])
    return out

def rulings_of(w):
    """规矩：RULINGS（圣裁）为底；存档 zh.rule_log 里的董事会决议改动追加在后。"""
    z = w.get("zh") or {}
    return RULINGS + [{"date": "R%d" % x["t"], "text": "%s：%s → %s（据：%s）" % (x["k"], json.dumps(x["old"], ensure_ascii=False), json.dumps(x["new"], ensure_ascii=False), x["by"])}
                      for x in z.get("rule_log", [])]

def zh_view(w):
    z = w["zh"]
    return {"cash": z["cash"], "reserve": z["reserve"], "grain": z["grain"], "assets": z["assets"], "leases": z["leases"], "holders": z["holders"],
            "pipe": z["pipe"], "ledger": z["ledger"][-12:], "rule": z["rule"], "acc_all": z["acc"].get("all", {})}

def extract(status=STATUS, sim=SIM, copy=COPY):
    taken = datetime.datetime.now(TZ)
    os.makedirs(copy, exist_ok=True)
    copy_status(status, os.path.join(copy, "status"))
    dd.stable_copy(sim, os.path.join(copy, "sim"))
    sc = os.path.join(copy, "sim")
    w = json.load(open(os.path.join(sc, "world.json"), encoding="utf-8"))
    files, clauses, timeline, charter, pending = scan_status(os.path.join(copy, "status"))
    _ok = lambda x: not any(k in x.get("text", "") for k in SUPERSEDED)
    clauses = [c for c in clauses if _ok(c)]; timeline = [t for t in timeline if _ok(t)]; pending = [q for q in pending if _ok(q)]
    missing = []
    est = None
    if w.get("abm"):
        try: est = estates(sc, w)
        except BaseException as e: missing.append("庄田统计失败：%s" % e)
    huang = w.get("huangchan")
    matters = [{"id": e["id"], "title": e["t"], "who": e.get("who"), "progress": e.get("p"), "due": e.get("due")}
               for e in w.get("active", []) if KEY.search(e.get("t", ""))]
    nt_hist = []
    for f in sorted(glob.glob(os.path.join(sc, "backups", "world-*.json"))):
        try: b = json.load(open(f, encoding="utf-8")); nt_hist.append((b["turn"], b["nt"]))
        except Exception: pass
    nt_hist = sorted({t: v for t, v in nt_hist if t <= w["turn"]}.items()) + [] if nt_hist else []
    hist = dict(nt_hist); hist[w["turn"]] = w["nt"]
    if not isinstance(huang, (list, dict)) or not huang:
        missing.append("资产总表/皇庄皇店清单：world.json huangchan 仍为「%s」" % huang)
    missing += ["招租合同、租户名单、租金数额：无", "卖股数额与认购人：无", "购置项目与在谈清单（林知夏）：无文件",
                "预算、分红、季报数字：无（只有规矩：盈余三分、季报张榜）"]
    nofile = [n for n in ("陆清晏", "沈知微", "林知夏") if not os.path.exists(os.path.join(copy, "status", n + ".md"))]
    if nofile: missing.append("、".join(nofile) + " 无各自状态文件")
    return {
        "taken_at": taken.strftime("%Y-%m-%d %H:%M") + " (UTC+8 上海)",
        "sim": {"turn": w["turn"], "date": w["date"], "neitang": w["nt"], "neitang_note": "暂定初值，暂无进项（rules.md）",
                "neiwan_strength": w.get("fac", {}).get("neiwan"), "huangchan": huang, "matters": matters,
                "neitang_history": [{"turn": t, "nt": v} for t, v in sorted(hist.items())], "note": w.get("_note")},
        "estates": est, "people": people_of(w), "charter": charter, "timeline": timeline, "pending": pending,
        "clauses": clauses, "files": files, "missing": missing, "rulings": rulings_of(w),
        **({"zonghui": zh_view(w)} if w.get("zh") else {}),
    }


# ---------- 画布模板（版式固定，只换数据） ----------
CANVAS_TEMPLATE = r"""// 由 /workspace/xchao-sim-dev/tools/fund_dashboard_data.py --tsx 自动生成；勿手改，改版式请改脚本里的模板。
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

const DATA: Fund = /*__DATA__*/null as unknown as Fund;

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
"""


def canvas_view(d):
    s = d["sim"]; est = (d["estates"] or {}).get("rows", [])
    today = datetime.datetime.now(TZ).date()
    nxt = next((t for t in d["timeline"] if t["state"] in ("未到", "今日")), None)
    land = sum(e["land_wanmu"] for e in est); ten = sum(e["tenant_hh"] for e in est)
    tiles = [{"label": "内帑", "value": "%.1f 万两" % s["neitang"], "detail": s["neitang_note"]}]
    if est:
        tiles.append({"label": "庄田实田（三省模拟）", "value": "%.1f 万亩" % land, "detail": "北直隶 %.1f 万亩，占 %.1f%%" % (est[0]["land_wanmu"], est[0]["share_pct"])})
        tiles.append({"label": "庄田佃户（三省模拟）", "value": "%s 户" % format(ten, ","), "detail": "约 %.1f 万口" % sum(e["tenant_wankou"] for e in est)})
    if nxt:
        days = (datetime.date.fromisoformat(nxt["date"]) - today).days
        tiles.append({"label": "下一节点", "value": nxt["label"] + ("（今日）" if days == 0 else "（%d 天后）" % days), "detail": nxt["text"]})
    if s.get("neiwan_strength") is not None:
        tiles.append({"label": "内廷势力", "value": str(s["neiwan_strength"]), "detail": "苏婉诗、陆清晏、沈知微同属内廷一系"})
    nb = len([c for c in d["charter"] if c["domain"] != "御批"])
    tiles.append({"label": "章程条目", "value": "%d 条" % nb, "detail": "10/20 御前会议所议，另御批 %d 条：全部赞同" % (len(d["charter"]) - nb)})
    tiles.append({"label": "待定事项", "value": "%d 件" % len(d["pending"]), "detail": "；".join(p["text"] for p in d["pending"])[:40] or "—"})
    hc = s["huangchan"]
    summary = ("内帑皇产总会（皇家基金会）：内帑 %.1f 万两（模拟值）%s。下面是班子分工、章程、日程和模拟里的庄田估算。"
               % (s["neitang"], "，资产总表：" + hc if isinstance(hc, str) and hc else ""))
    return {
        "takenAt": d["taken_at"], "turn": s["turn"], "date": s["date"], "summary": summary, "tiles": tiles,
        "people": d["people"],
        "estates": [{"prov": e["prov"], "hh": e["hh"], "land": e["land_wanmu"], "share": e["share_pct"], "tenantHh": e["tenant_hh"], "tenantKou": e["tenant_wankou"]} for e in est],
        "e02Frac": (d["estates"] or {}).get("e02_frac"),
        "charter": d["charter"], "timeline": [{k: t[k] for k in ("label", "who", "text", "state")} for t in d["timeline"]],
        "pending": d["pending"], "matters": [{"id": m["id"], "title": m["title"], "who": m["who"] or "—", "progress": m["progress"] or 0, "due": m["due"] or 0} for m in s["matters"]],
        "clauses": [{k: c[k] for k in ("who", "field", "text", "updated")} for c in d["clauses"]],
        "ntHistory": s["neitang_history"],
        "sources": ["/workspace/xchao-status/（" + "、".join(f["file"] for f in d["files"]) + "）", "/workspace/xchao-sim/world.json", "/workspace/xchao-sim/abm_state.npz"],
        "missing": d["missing"], "huangchan": str(s["huangchan"]), "rulings": d.get("rulings", []),
    }


def render_tsx(d):
    return CANVAS_TEMPLATE.replace("/*__DATA__*/null as unknown as Fund", json.dumps(canvas_view(d), ensure_ascii=False, indent=1))


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--status", default=STATUS); ap.add_argument("--sim", default=SIM); ap.add_argument("--copy", default=COPY)
    ap.add_argument("-o", "--out"); ap.add_argument("--tsx")
    a = ap.parse_args()
    for live in (a.status, a.sim):
        if os.path.abspath(a.copy).startswith(os.path.abspath(live)): raise SystemExit("--copy 不能在源目录里")
    d = extract(a.status, a.sim, a.copy)
    s = json.dumps(d, ensure_ascii=False, indent=1)
    if a.out: open(a.out, "w", encoding="utf-8").write(s)
    if a.tsx:
        open(a.tsx, "w", encoding="utf-8").write(render_tsx(d))
        print("已写 %s（取数 %s）" % (a.tsx, d["taken_at"]), file=sys.stderr)
    if not a.out and not a.tsx: print(s)


if __name__ == "__main__":
    main()
