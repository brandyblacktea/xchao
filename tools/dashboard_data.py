#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""X朝 国势面板数据提取（只读）。

把线上目录（默认 /workspace/xchao-sim）复制到临时目录（默认 /tmp/xchao-dash），
在副本上跑 `python3 sim.py status`（只读命令），并直接解析 world.json / log.md /
backups/ / abm_state.npz，输出一份 JSON：当前指标 + 历史序列。

绝不写线上目录；不跑 act/policy/undo/month/play/init/abm/bal 等任何写命令。
复制时若线上文件在变（另有人部署），自动重抄（最多 6 次）。

用法：
  python3 tools/dashboard_data.py                       # JSON 打到 stdout
  python3 tools/dashboard_data.py -o /tmp/xchao-dash.json
  python3 tools/dashboard_data.py --tsx /workspace/xchao-sim-dev/dashboard.canvas.tsx   # 生成整份画布源码
  python3 tools/dashboard_data.py --live /path/to/xchao-sim --copy /tmp/xchao-dash
"""
import argparse, datetime, glob, hashlib, importlib.util, json, os, re, shutil, subprocess, sys, time

LIVE = "/workspace/xchao-sim"
COPY = "/tmp/xchao-dash"
WANT = ["world.json", "log.md", "abm_state.npz", "sim.py", "socsim.py"]
TZ = datetime.timezone(datetime.timedelta(hours=8), "Asia/Shanghai")
FAC_CN_FALLBACK = {"neige": "内阁", "silijian": "司礼监", "duchayuan": "都察院", "jinyiwei": "锦衣卫", "neiwan": "内廷"}
KIND_CN = {"case": "案件", "decide": "待圣裁", "project": "工程", "policy": "新政", "rebel": "叛乱"}
ARMY_CN = {"jingying": "京营", "xuanda": "宣大", "jizhen": "蓟镇", "newarmy": "新军"}


def _sig(d):
    """线上目录指纹：关键文件 + backups 下各文件的 (名, 大小, mtime_ns, 内容哈希)。"""
    out = []
    files = [os.path.join(d, f) for f in WANT] + sorted(glob.glob(os.path.join(d, "backups", "*")))
    for p in files:
        if not os.path.isfile(p): out.append((p, None)); continue
        st = os.stat(p)
        h = hashlib.sha1()
        with open(p, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""): h.update(chunk)
        out.append((os.path.relpath(p, d), st.st_size, st.st_mtime_ns, h.hexdigest()))
    return out


def stable_copy(live, dst, tries=6):
    """整目录复制到 dst（先删旧副本）；复制前后指纹一致才算数，否则重抄。只读线上目录。"""
    for i in range(tries):
        before = _sig(live)
        if os.path.exists(dst): shutil.rmtree(dst)
        shutil.copytree(live, dst, ignore=shutil.ignore_patterns("__pycache__", "*.tmp"))
        after = _sig(live)
        if before == after:
            return {"tries": i + 1, "files": {x[0]: x[3] for x in after if len(x) > 1 and x[1] is not None}}
        time.sleep(1.0 + i)
    raise SystemExit("线上目录持续变动，%d 次复制均不一致，稍后再试" % tries)


def load_mod(name, path):
    spec = importlib.util.spec_from_file_location("xchao_dash_" + name, path)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


def run_status(copy):
    r = subprocess.run([sys.executable, "sim.py", "--world", os.path.join(copy, "world.json"), "status"],
                       cwd=copy, capture_output=True, text=True, timeout=120)
    return {"ok": r.returncode == 0, "text": r.stdout.strip(), "stderr": r.stderr.strip()[-2000:]}


# ---------- 历史 ----------
R_LINE = re.compile(r"^- R(\d+) (\S+?)｜(.*)$")
UNDO_LINE = re.compile(r"^- ↩ 撤销：第(\d+)回合 → 回到第(\d+)回合（(.+?)）")
CHG = {"tc": r"太仓 ([\d.\-]+)→([\d.\-]+)", "minxin": r"(?<![直浙大省])民心 ([\d.\-]+)→([\d.\-]+)", "beilu": r"北虏 ([\d.\-]+)→([\d.\-]+)"}
MONTH_LINE = re.compile(r"月账")


def parse_log(text, w0):
    """从 log.md 逐回合还原 太仓/民心/北虏。act 行带「太仓 a→b」之类变化（只列前 6 项，
    未列者视为不变）；撤销行把序列截回目标回合。另收「月账」行（若有）。"""
    pts = {}       # turn -> {"date","tc","minxin","beilu","src"}
    months = []
    lines = text.splitlines()
    for ln in lines:
        m = UNDO_LINE.match(ln)
        if m:
            to = int(m.group(2))
            for t in [t for t in pts if t > to]: del pts[t]
            months = [x for x in months if x.get("turn", 0) <= to]
            continue
        m = R_LINE.match(ln)
        if not m: continue
        turn, date, body = int(m.group(1)), m.group(2), m.group(3)
        if MONTH_LINE.search(body):
            mm = {"turn": turn, "date": date, "raw": body}
            for k, pat in (("tc", r"太仓\s*([\d.\-]+)"), ("minxin", r"民心\s*([\d.\-]+)"), ("net", r"净\s*([\d.\-]+)")):
                x = re.search(pat, body)
                if x: mm[k] = float(x.group(1))
            months.append(mm)
        found = {}
        for k, pat in CHG.items():
            x = re.search(pat, body)
            if x: found[k] = (float(x.group(1)), float(x.group(2)))
        if not found: continue
        # act 行记的是「旬初日期」，结算后进入 turn；起点值记到 turn-1
        prev = pts.get(turn - 1)
        if prev is None:
            prev = {"turn": turn - 1, "date": date, "src": "log"}
            pts[turn - 1] = prev
        cur = {"turn": turn, "date": None, "src": "log"}
        for k in CHG:
            if k in found:
                prev.setdefault(k, found[k][0]); cur[k] = found[k][1]
        pts[turn] = cur
    # 补齐：未列出的项沿用上一回合
    last = {}
    for t in sorted(pts):
        for k in CHG:
            if k in pts[t]: last[k] = pts[t][k]
            elif k in last: pts[t][k] = last[k]
    return pts, months


def parse_backups(copy):
    """backups/world-*-tNNNN.json 是每次写入前的整份快照：同回合取最新一份。"""
    out = {}
    for f in sorted(glob.glob(os.path.join(copy, "backups", "world-*.json"))):
        try:
            with open(f, encoding="utf-8") as fh: w = json.load(fh)
        except Exception:
            continue
        out[int(w.get("turn", 0))] = {"turn": int(w.get("turn", 0)), "date": w.get("date"), "tc": w.get("tc"),
                                      "minxin": w.get("minxin"), "beilu": w.get("beilu"), "src": "backup"}
    return out


def build_history(w, log_pts, bk_pts):
    cur_t = int(w["turn"])
    merged = {}
    for src in (log_pts, bk_pts):
        for t, p in src.items():
            if t > cur_t: continue   # 撤销后留下的旧分支快照不算
            q = merged.setdefault(t, {"turn": t})
            for k, v in p.items():
                if v is not None: q[k] = v
    merged[cur_t] = {"turn": cur_t, "date": w["date"], "tc": w["tc"], "minxin": w["minxin"], "beilu": w["beilu"], "src": "world"}
    pts = [merged[t] for t in sorted(merged) if all(k in merged[t] for k in ("tc", "minxin", "beilu"))]
    return pts


# ---------- 主体 ----------
def extract(live=LIVE, copy=COPY):
    taken = datetime.datetime.now(TZ)
    cp = stable_copy(live, copy)
    with open(os.path.join(copy, "world.json"), encoding="utf-8") as f: w = json.load(f)
    log_text = open(os.path.join(copy, "log.md"), encoding="utf-8").read() if os.path.exists(os.path.join(copy, "log.md")) else ""
    status = run_status(copy)
    missing = []

    sim = None
    try:
        sim = load_mod("sim", os.path.join(copy, "sim.py"))
    except Exception as e:
        missing.append("sim.py 无法导入（%s），派系名/官职用内置表" % e)
    fac_cn = getattr(sim, "FAC_CN", FAC_CN_FALLBACK)
    # 班子表：存档有 roster（Z0 人事动态化）就读存档，否则退回 sim.py 的 ROSTER 常量
    roster = ({r["name"]: (r["post"], r["fac"]) for r in w["roster"]} if "roster" in w
              else (sim.roster_map(w) if hasattr(sim, "roster_map") else getattr(sim, "ROSTER", {})))

    provs = []
    for name, p in w.get("prov", {}).items():
        provs.append({"name": name, "minxin": p.get("min"), "tax": p.get("tax"), "grain": p.get("grain"), "pop": p.get("pop")})

    officials = []
    for name, v in (w.get("loy", {}).items() if "roster" not in w else  # 有名册：列整个班子（未记忠好者取默认）
                    [(r["name"], w.get("loy", {}).get(r["name"], getattr(sim, "DEFAULT_LOY", [65, 50]))) for r in w["roster"]]):
        post, fac = roster.get(name, (None, None))
        officials.append({"name": name, "loyalty": v[0], "favor": v[1], "post": w.get("posts", {}).get(name) or post,
                          "faction": fac_cn.get(fac, fac) if fac else None})

    matters = []
    for e in w.get("active", []):
        matters.append({"id": e.get("id"), "title": e.get("t"), "who": e.get("who"), "kind": e.get("k"),
                        "kind_cn": KIND_CN.get(e.get("k"), e.get("k")), "progress": e.get("p"), "rate": e.get("r"),
                        "due": e.get("due"), "shi": e.get("s"), "lv": e.get("lv"), "cost": e.get("cost"),
                        "loot": e.get("loot"), "hits": fac_cn.get(e.get("hits"), e.get("hits")) if e.get("hits") else None,
                        "on_done": e.get("done"),
                        "pending": e.get("k") != "rebel" and (e.get("who") == "皇上" or e.get("due", 1) < 0)})
    # 待圣裁：同 sim.pending() 的规则，但不截断到 2 条
    pend = ["%s %s 势%d" % (e["id"], e["t"], e["s"]) for e in w.get("active", []) if e.get("k") == "rebel"]
    pend += [pv + "灾荒待赈" for pv in w.get("flags", {}).get("zai", {})]
    if w.get("flags", {}).get("raid"): pend.append("北虏扰边待应")
    pend += ["%s %s%s" % (e["id"], e["t"], "（逾期）" if e.get("due", 1) < 0 else "")
             for e in w.get("active", []) if e.get("k") != "rebel" and (e.get("who") == "皇上" or e.get("due", 1) < 0)]

    abm = w.get("abm") or None
    policies = []
    if abm:
        for k, v in (abm.get("pol") or {}).items():
            policies.append({"name": k, "value": v.get("v"), "turns_left": v.get("t"), "permanent": (v.get("t") or 0) <= 0})

    social = None
    if abm:
        so = w.get("soc") or {}
        names = abm.get("provs", ["北直隶", "浙江", "宣大"])
        agg = None
        try:
            ss = load_mod("socsim", os.path.join(copy, "socsim.py"))
            S = ss.load(os.path.join(copy, "abm_state.npz"), w)
            agg = {k: [float(x) for x in v] for k, v in ss.aggregate(S).items()}
        except BaseException as e:
            missing.append("abm_state.npz 汇总失败（%s），只用 world.json 的 soc 摘要" % e)
        rows = []
        for i, n in enumerate(names):
            g = lambda key: (so.get(key) or [None] * 3)[i] if so.get(key) is not None else None
            r = {"name": n, "price": g("价"), "liumin_pct": g("流"), "jianbing_pct": g("兼"), "luan_wankou": g("乱"),
                 "famine_pct": g("饥"), "anger": g("怨"), "arrear_wanliang": g("欠"), "collect_rate": g("征")}
            if agg:
                r.update({"pop_wankou": round(agg["pop"][i], 1), "grain_per_hh": round(agg["grain_hh"][i], 2),
                          "minxin_abm": round(agg["min_abm"][i], 1),
                          "jianbing_pct_npz": round(agg["jian"][i] * 100, 1)})
            rows.append(r)
        social = {"turn": so.get("t"), "households": abm.get("n"), "version": abm.get("v"),
                  "provinces": rows, "causes": so.get("因") or []}
        if not so.get("因"): missing.append("主因：soc 中暂无「因」（第0回合尚未结算过一旬）")

    log_pts, months = parse_log(log_text, w)
    bk_pts = parse_backups(copy)
    history = build_history(w, log_pts, bk_pts)
    if len(history) < 2: missing.append("历史只有 %d 个点（第%d回合），无趋势可画" % (len(history), w["turn"]))
    if not months: missing.append("log.md 中暂无月账行")

    return {
        "taken_at": taken.strftime("%Y-%m-%d %H:%M") + " (UTC+8 上海)",
        "taken_at_iso": taken.isoformat(timespec="seconds"),
        "source": live, "copy": copy, "copy_tries": cp["tries"],
        "current": {
            "turn": w["turn"], "date": w["date"], "diff": w.get("diff"), "note": w.get("_note"), "unit": w.get("_unit"),
            "taicang": w["tc"], "neitang": w["nt"], "grain": w["grain"],
            **({"zonghui": {"cash": w["zh"]["cash"], "reserve": w["zh"]["reserve"], "assets": len(w["zh"]["assets"]), "pipe": len(w["zh"]["pipe"])}}
               if w.get("zh") else {}),
            "minxin": w["minxin"], "beilu": w["beilu"], "wokou": w["wokou"], "dang": w["dang"],
            "provinces": provs,
            "factions": [{"key": k, "name": fac_cn.get(k, k), "strength": v} for k, v in w.get("fac", {}).items()],
            "army": {ARMY_CN.get(k, k): v for k, v in w.get("army", {}).items() if k != "kongE"},
            "army_kong_pct": round(w.get("army", {}).get("kongE", 0) * 100),
            "officials": officials, "posts": w.get("posts", {}), "flags": w.get("flags", {}),
            "huangchan": w.get("huangchan"),
            "matters": matters, "pending": pend, "policies": policies,
            "abm_on": bool(abm), "balance_on": bool(w.get("bal")),
            "month_acc": w.get("acc"), "last_month": w.get("lastm"),
            "social": social,
        },
        "history": history,
        "monthly": months,
        "log_tail": [l for l in log_text.splitlines() if l.startswith("- ")][-10:],
        "status_text": status["text"], "status_ok": status["ok"], "status_err": status["stderr"],
        "missing": missing,
    }


# ---------- 画布模板（版式固定，只换数据） ----------
CANVAS_TEMPLATE = r"""// 由 /workspace/xchao-sim-dev/tools/dashboard_data.py --tsx 自动生成；勿手改，改版式请改脚本里的模板。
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

const DATA: Dash = /*__DATA__*/null as unknown as Dash;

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
"""


def canvas_view(d):
    """把 extract() 结果压成画布用的精简数据（字段与模板里的 Dash 类型一一对应）。"""
    c = d["current"]; so = c.get("social") or {}
    num = lambda v: None if v is None else float(v)
    pend_n = len(c["pending"])
    tiles = [
        {"label": "太仓", "value": "%.1f 万两" % c["taicang"], "detail": "太仓粮 %.0f 万石" % c["grain"]},
        {"label": "内帑", "value": "%.1f 万两" % c["neitang"], "detail": "皇庄：%s" % (c.get("huangchan") or "—")},
        {"label": "民心", "value": "%d" % c["minxin"], "detail": "，".join("%s%s" % (p["name"], p["minxin"]) for p in c["provinces"])},
        {"label": "北虏", "value": "%d" % c["beilu"], "detail": "宣大兵 %s 万" % c["army"].get("宣大", "—")},
        {"label": "倭寇", "value": "%d" % c["wokou"], "detail": "浙江民心 %s" % next((p["minxin"] for p in c["provinces"] if p["name"] == "浙江"), "—")},
        {"label": "党争", "value": "%d" % c["dang"], "detail": "内阁 %s，司礼监 %s" % tuple(next((x["strength"] for x in c["factions"] if x["name"] == n), "—") for n in ("内阁", "司礼监"))},
        {"label": "在办事项", "value": "%d 件" % len(c["matters"]), "detail": "待圣裁 %d 件" % pend_n},
        {"label": "兵额", "value": "%g 万" % sum(c["army"].values()), "detail": "空额 %d%%" % c["army_kong_pct"]},
    ]
    social = []
    for r in so.get("provinces", []):
        social.append({"name": r["name"], "price": num(r.get("price")), "liumin": num(r.get("liumin_pct")), "jianbing": num(r.get("jianbing_pct")),
                       "luan": num(r.get("luan_wankou")), "famine": num(r.get("famine_pct")), "anger": num(r.get("anger")),
                       "arrear": num(r.get("arrear_wanliang")), "collect": num(r.get("collect_rate")), "pop": num(r.get("pop_wankou")),
                       "grainHh": num(r.get("grain_per_hh")), "minxinAbm": num(r.get("minxin_abm"))})
    def done_txt(o):
        return "，".join("%s%+g" % (k, v) for k, v in (o or {}).items())
    matters = [{"id": m["id"], "title": m["title"], "kind": m["kind_cn"] or "—", "who": m["who"] or "—",
                "progress": num(m["progress"]), "rate": num(m["rate"]), "due": num(m["due"]), "shi": num(m["shi"]),
                "lv": num(m["lv"]), "cost": num(m["cost"]), "hits": m["hits"] or "", "onDone": done_txt(m["on_done"]),
                "pending": bool(m["pending"])} for m in c["matters"]]
    return {
        "date": c["date"], "turn": c["turn"], "diff": c.get("diff") or "", "note": c.get("note") or "", "takenAt": d["taken_at"],
        "tiles": tiles,
        "provinces": [{k: (num(p[k]) if k != "name" else p[k]) for k in ("name", "minxin", "tax", "grain", "pop")} for p in c["provinces"]],
        "social": social, "households": num(so.get("households")), "causes": list(so.get("causes") or []),
        "matters": matters, "pending": c["pending"],
        "policies": [{"name": p["name"], "value": num(p["value"]), "left": "常行" if p["permanent"] else "余%d旬" % p["turns_left"]} for p in c["policies"]],
        "abmOn": c["abm_on"], "balanceOn": c["balance_on"],
        "factions": [{"name": x["name"], "strength": x["strength"]} for x in c["factions"]],
        "officials": [{"name": o["name"], "post": o["post"] or "—", "faction": o["faction"] or "—", "loyalty": o["loyalty"], "favor": o["favor"]} for o in c["officials"]],
        "army": "，".join("%s%g" % (k, v) for k, v in c["army"].items()) + "（空额%d%%）" % c["army_kong_pct"],
        "history": [{"turn": h["turn"], "date": h.get("date") or "", "tc": h["tc"], "minxin": h["minxin"], "beilu": h["beilu"]} for h in d["history"]],
        "monthly": [{"label": m.get("date") or ("R%d" % m["turn"]), "tc": num(m.get("tc")), "minxin": num(m.get("minxin")), "net": num(m.get("net"))} for m in d["monthly"]],
    }


def render_tsx(d):
    data = json.dumps(canvas_view(d), ensure_ascii=False, indent=1)
    return CANVAS_TEMPLATE.replace("/*__DATA__*/null as unknown as Dash", data)


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--live", default=LIVE); ap.add_argument("--copy", default=COPY)
    ap.add_argument("-o", "--out", help="JSON 写到此文件（缺省且未给 --tsx 时打到 stdout）")
    ap.add_argument("--tsx", help="把完整画布模块（数据内嵌）写到此 .canvas.tsx 文件")
    ap.add_argument("--compact", action="store_true")
    a = ap.parse_args()
    if os.path.abspath(a.copy) == os.path.abspath(a.live): raise SystemExit("--copy 不能等于线上目录")
    d = extract(a.live, a.copy)
    s = json.dumps(d, ensure_ascii=False, indent=None if a.compact else 1)
    if a.out:
        with open(a.out, "w", encoding="utf-8") as f: f.write(s)
    if a.tsx:
        with open(a.tsx, "w", encoding="utf-8") as f: f.write(render_tsx(d))
        print("已写 %s（第%d回合 %s，取数 %s）" % (a.tsx, d["current"]["turn"], d["current"]["date"], d["taken_at"]), file=sys.stderr)
    if not a.out and not a.tsx:
        print(s)


if __name__ == "__main__":
    main()
