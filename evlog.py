# -*- coding: utf-8 -*-
"""X朝 因果事件日志（J2 核心）· 只追加结构化差分日志、锚表传播、自动归档与撤销作废。

硬约束：
1. 不做任何随机数调用，不改动 world 键值或键序，不影响结算结果。
2. 日志记录中不含任何墙钟时间（可重现：同输入必出逐字节相同日志）。
3. 内部异常一律捕获并写入 events/errors.jsonl，绝不中断主命令（STRICT 模式除外）。
"""
import contextlib
import copy
import glob
import hashlib
import json
import os
import shutil
import sys

# ---------------- 锚前缀表（0-3 全模块覆盖） ----------------
ANCHOR_PREFIXES = [
    "active.<id>",
    "flags.zai.<省>",
    "flags.raid",
    "flags.wo",
    "abm.inj.<省>",
    "abm.pol.<键>",
    "bal",
    "xiang.prov.<省>",
    "xiang.units.<省>",
    "xiang.cfg",
    "qi.items.<id>",
    "qi.cfg",
    "zh.pipe.<id>",
    "zh.leases.<id>",
    "zh.stakes.<co>",
    "zh.assets.<id>",
    "zh.rule",
    "zh",
    "cos.list.<id>",
    "shang",
    "auto.cfg",
    "auto.duty_q",
    "auto.queue",
    "auto.hui.<id>",
    "roster.<name>",
    "posts.<name>",
    "org_ext",
]

# ---------------- 随机事件内外生查表 ----------------
RANDOM_RK_TABLE = {
    "灾": "exo", "水旱蝗灾": "exo",
    "虏": "exo", "北虏扰边": "exo",
    "倭": "exo", "倭寇犯浙闽": "exo",
    "丰": "exo", "丰年商税畅旺": "exo",
    "党": "endo", "党争弹章": "endo",
    "贪": "endo", "贪墨案发": "endo",
    "逆": "endo", "宗藩边将谋逆苗头": "endo",
}

MAX_RECENT = 50
ROTATE_TURNS = 30
ROTATE_BYTES = 256 * 1024

STRICT = False
FAIL_NEXT_WRITE = False
DISABLE_ROTATE = False

_TX = None
_LAST_ARGV = None


def _should_fail_write():
    global FAIL_NEXT_WRITE
    if FAIL_NEXT_WRITE or os.environ.get("XCHAO_EVLOG_FAIL_WRITE") == "1":
        FAIL_NEXT_WRITE = False
        os.environ.pop("XCHAO_EVLOG_FAIL_WRITE", None)
        return True
    return False


def _is_rotate_disabled():
    return DISABLE_ROTATE or os.environ.get("XCHAO_DISABLE_ROTATE") == "1"


def _is_strict():
    return STRICT or os.environ.get("XCHAO_EVLOG_STRICT") == "1"


def _handle_error(ev_dir, where, exc):
    if _is_strict():
        raise exc
    try:
        if ev_dir:
            os.makedirs(ev_dir, exist_ok=True)
            err_path = os.path.join(ev_dir, "errors.jsonl")
            rec = {"k": "evlog_error", "where": where, "err": "%s: %s" % (type(exc).__name__, exc)}
            with open(err_path, "a", encoding="utf-8") as f:
                f.write(_dumps_line(rec) + "\n")
    except Exception:
        pass


def _dumps_line(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


# ---------------- 快照与结构化差分 ----------------
class Snap(dict):
    """展平后的世界快照：{json_path: 叶值}，并附带非 id 数组原值供长度变化整组记录。"""
    def __init__(self):
        super().__init__()
        self._lists = {}


_LIST_KEY_FIELDS = {
    "active": "id",
    "qi.items": "id",
    "zh.pipe": "id",
    "zh.leases": "id",
    "zh.assets": "id",
    "zh.stakes": "co",
    "cos.list": "id",
    "roster": "name",
}


def _list_key_field(path, lst):
    kf = _LIST_KEY_FIELDS.get(path)
    if kf and (not lst or all(isinstance(x, dict) and kf in x for x in lst)):
        return kf
    if lst and all(isinstance(x, dict) and "id" in x for x in lst):
        return "id"
    return None


def _eq_val(a, b):
    if a is None or b is None:
        return a is b
    if isinstance(a, bool) or isinstance(b, bool):
        return type(a) is type(b) and a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return a == b
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(_eq_val(x, y) for x, y in zip(a, b))
    return type(a) is type(b) and a == b


def _walk_snap(obj, prefix, out, lists_out=None, skip_root_meta=False):
    if isinstance(obj, dict):
        for k, v in obj.items():
            if skip_root_meta and not prefix and k in ("turn", "date"):
                continue
            p = "%s.%s" % (prefix, k) if prefix else str(k)
            _walk_snap(v, p, out, lists_out=lists_out, skip_root_meta=skip_root_meta)
    elif isinstance(obj, list):
        kf = _list_key_field(prefix, obj)
        if kf is not None:
            for item in obj:
                if isinstance(item, dict) and kf in item:
                    eid = str(item[kf])
                    _walk_snap(item, "%s.%s" % (prefix, eid), out, lists_out=lists_out, skip_root_meta=skip_root_meta)
        else:
            if lists_out is not None:
                lists_out[prefix] = copy.deepcopy(obj)
            for idx, item in enumerate(obj):
                _walk_snap(item, "%s.%d" % (prefix, idx), out, lists_out=lists_out, skip_root_meta=skip_root_meta)
    else:
        if obj is not None:
            out[prefix] = obj


def snap(w):
    """把 world 展平为 {json_path: 值}；turn、date 已在记录头，不进 d。
    带 id 的数组元素按 id 定位（如 active.E03.p），其余数组按下标。
    """
    out = Snap()
    if not isinstance(w, dict):
        return out
    _walk_snap(w, "", out, lists_out=out._lists, skip_root_meta=True)
    return out


def delta(a, b):
    """计算结构化差分 {path: [old, new]}。
    键次序确定：先按新状态次序，再列已删键（与 sim.diff 同理）。
    非 id 数组长度变化时整组记录 [old_list, new_list]。
    """
    sa = a if isinstance(a, Snap) else (snap(a) if isinstance(a, dict) and ("turn" in a or any(isinstance(v, (dict, list)) for v in a.values())) else a)
    sb = b if isinstance(b, Snap) else (snap(b) if isinstance(b, dict) and ("turn" in b or any(isinstance(v, (dict, list)) for v in b.values())) else b)
    lists_a = getattr(sa, "_lists", {})
    lists_b = getattr(sb, "_lists", {})

    whole_lists = set()
    for lp in sorted(set(lists_a) & set(lists_b)):
        if len(lists_a[lp]) != len(lists_b[lp]):
            whole_lists.add(lp)

    keys = list(sb.keys()) + [k for k in sa.keys() if k not in sb]
    d = {}
    emitted_whole = set()

    for k in keys:
        matched_lp = None
        for lp in sorted(whole_lists):
            if k == lp or k.startswith(lp + "."):
                matched_lp = lp
                break
        if matched_lp is not None:
            if matched_lp not in emitted_whole:
                emitted_whole.add(matched_lp)
                la, lb = lists_a.get(matched_lp), lists_b.get(matched_lp)
                if not _eq_val(la, lb):
                    d[matched_lp] = [copy.deepcopy(la), copy.deepcopy(lb)]
            continue

        va, vb = sa.get(k), sb.get(k)
        if _eq_val(va, vb):
            continue
        d[k] = [copy.deepcopy(va), copy.deepcopy(vb)]

    for lp in sorted(whole_lists - emitted_whole):
        la, lb = lists_a.get(lp), lists_b.get(lp)
        if not _eq_val(la, lb):
            d[lp] = [copy.deepcopy(la), copy.deepcopy(lb)]

    return d


def _expand_leaf_delta(d):
    """把可能含整组列表的 d 按与 snap() 一致的规则展开成纯叶路径字典，供残差合成校验。"""
    out = {}
    for k, pair in d.items():
        ov, nv = pair[0], pair[1]
        if isinstance(ov, (dict, list)) or isinstance(nv, (dict, list)):
            lo = {}
            ln = {}
            if ov is not None:
                _walk_snap(ov, k, lo)
            if nv is not None:
                _walk_snap(nv, k, ln)
            keys = list(ln.keys()) + [p for p in lo if p not in ln]
            for p in keys:
                vo = lo.get(p)
                vn = ln.get(p)
                if not _eq_val(vo, vn):
                    out[p] = [vo, vn]
        else:
            out[k] = [ov, nv]
    return out


def compute_residual(tx_before_snap, tx_after_snap, steps):
    """比较事务前后 world，减去本事务各步 d 的合成，返回残差字典。"""
    tx_d = delta(tx_before_snap, tx_after_snap)
    tx_leaf = _expand_leaf_delta(tx_d)

    # 逐步追踪每个叶路径的 [起始值, 当前值]
    composed = {}
    gap_res = {}
    for stp in steps:
        leaf_d = _expand_leaf_delta(stp.d)
        for p, (ov, nv) in leaf_d.items():
            if p not in composed:
                tx_init = tx_before_snap.get(p)
                if not _eq_val(ov, tx_init):
                    gap_res[p] = [tx_init, ov]
                composed[p] = [ov, nv]
            else:
                orig_o, prev_n = composed[p]
                if not _eq_val(prev_n, ov):
                    gap_res[p] = [prev_n, ov]
                composed[p] = [orig_o, nv]

    res = {}
    all_paths = list(tx_leaf.keys()) + [p for p in composed if p not in tx_leaf] + [p for p in gap_res if p not in tx_leaf and p not in composed]
    seen = set()
    for p in all_paths:
        if p in seen:
            continue
        seen.add(p)
        tx_o = tx_before_snap.get(p)
        tx_n = tx_after_snap.get(p)
        if p in gap_res:
            res[p] = gap_res[p]
        elif p not in composed:
            if not _eq_val(tx_o, tx_n):
                res[p] = [tx_o, tx_n]
        else:
            c_o, c_n = composed[p]
            if not _eq_val(c_n, tx_n):
                res[p] = [c_n, tx_n]
    return res


# ---------------- 锚表匹配与更新 ----------------
def match_anchor_prefix(path):
    """检查路径是否归属 ANCHOR_PREFIXES 中的某条模式，返回具体锚键（如 active.E03）或 None。"""
    path_parts = path.split(".")
    for pat in ANCHOR_PREFIXES:
        pat_parts = pat.split(".")
        if len(path_parts) < len(pat_parts):
            continue
        ok = True
        for pp, kp in zip(pat_parts, path_parts):
            if pp.startswith("<") and pp.endswith(">"):
                continue
            if pp != kp:
                ok = False
                break
        if ok:
            return ".".join(path_parts[:len(pat_parts)])
    return None


def anchor_exists(snap_obj, anchor_key):
    """判断锚键对应的对象在当前快照中是否仍然在场。"""
    if anchor_key in snap_obj:
        return True
    prefix = anchor_key + "."
    return any(k.startswith(prefix) for k in snap_obj)


def extract_anchors_from_snap(snap_obj, step_id):
    """从快照提取全部初始在场锚键，全部指向 step_id。"""
    anchors = {}
    for k in snap_obj:
        ak = match_anchor_prefix(k)
        if ak and ak not in anchors:
            anchors[ak] = step_id
    return anchors


def _update_anchors_for_step(anchors, d, after_snap, step_id):
    touched = []
    for k in d:
        ak = match_anchor_prefix(k)
        if ak and ak not in touched:
            touched.append(ak)
    for ak in touched:
        if anchor_exists(after_snap, ak):
            anchors[ak] = step_id
        else:
            anchors.pop(ak, None)


def _dedup_list(seq):
    seen = set()
    out = []
    for x in seq:
        if x and x not in seen:
            seen.add(x)
            out.append(x)
    return out


# ---------------- 索引与文件读写 ----------------
def _ev_dir_of(st_or_dir):
    base = st_or_dir if isinstance(st_or_dir, str) else st_or_dir.dir
    return os.path.join(base, "events")


def _load_index(ev_dir):
    idx_path = os.path.join(ev_dir, "index.json")
    if not os.path.exists(idx_path):
        return None
    with open(idx_path, encoding="utf-8") as f:
        return json.load(f)


def _save_index(ev_dir, idx):
    os.makedirs(ev_dir, exist_ok=True)
    idx_path = os.path.join(ev_dir, "index.json")
    tmp = idx_path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(idx, f, ensure_ascii=False, indent=1)
        f.write("\n")
    os.replace(tmp, idx_path)


def _append_cur(ev_dir, records):
    if _should_fail_write():
        raise OSError("模拟写盘失败 (FAIL_NEXT_WRITE)")
    if not records:
        return
    os.makedirs(ev_dir, exist_ok=True)
    cur_path = os.path.join(ev_dir, "cur.jsonl")
    with open(cur_path, "a", encoding="utf-8") as f:
        for r in records:
            f.write(_dumps_line(r) + "\n")


# ---------------- 滚动归档 ----------------
def arch_files(ev_dir):
    """按起止旬排序返回所有 arch-<起>-<止>.jsonl 路径。"""
    if not os.path.isdir(ev_dir):
        return []
    out = []
    for p in glob.glob(os.path.join(ev_dir, "arch-*.jsonl")):
        base = os.path.basename(p)
        if base.startswith("arch-") and base.endswith(".jsonl"):
            body = base[5:-6]
            parts = body.split("-")
            if len(parts) == 2 and parts[0].lstrip("-").isdigit() and parts[1].lstrip("-").isdigit():
                out.append(((int(parts[0]), int(parts[1])), p))
    out.sort(key=lambda x: x[0])
    return [p for _, p in out]


def rotate_if_needed(ev_dir, current_turn=None):
    """检查 cur.jsonl：最早记录的 turn <= 当前 turn - 30 或文件超过 256 KB 时归档。"""
    if _is_rotate_disabled():
        return
    cur_path = os.path.join(ev_dir, "cur.jsonl")
    if not os.path.exists(cur_path):
        return
    size = os.path.getsize(cur_path)
    with open(cur_path, encoding="utf-8") as f:
        raw_lines = [ln for ln in f.read().splitlines() if ln.strip()]
    if not raw_lines:
        return

    parsed = []
    last_turn = 0
    turns = []
    for ln in raw_lines:
        obj = json.loads(ln)
        if "turn" in obj:
            last_turn = int(obj["turn"])
            turns.append(last_turn)
        parsed.append((last_turn, ln, obj))

    if not turns:
        return
    min_turn = min(turns)
    max_turn = current_turn if current_turn is not None else max(turns)
    cutoff = max_turn - ROTATE_TURNS

    need_rotate = (min_turn <= cutoff) or (size > ROTATE_BYTES)
    if not need_rotate:
        return

    arch_lines = []
    keep_lines = []
    arch_turns = []

    if min_turn <= cutoff:
        for t, ln, _ in parsed:
            if t <= cutoff:
                arch_lines.append(ln)
                arch_turns.append(t)
            else:
                keep_lines.append(ln)
    else:
        # 仅因超过 256 KB 触发而旬跨度不足 30 旬时：若有多旬则归档早于最新旬的记录，否则归档前半段
        if min_turn < max_turn:
            for t, ln, _ in parsed:
                if t < max_turn:
                    arch_lines.append(ln)
                    arch_turns.append(t)
                else:
                    keep_lines.append(ln)
        else:
            half = max(1, len(parsed) // 2)
            for t, ln, _ in parsed[:half]:
                arch_lines.append(ln)
                arch_turns.append(t)
            for t, ln, _ in parsed[half:]:
                keep_lines.append(ln)

    if not arch_lines:
        return

    t_start, t_end = min(arch_turns), max(arch_turns)
    arch_path = os.path.join(ev_dir, "arch-%d-%d.jsonl" % (t_start, t_end))
    with open(arch_path, "a", encoding="utf-8") as f:
        for ln in arch_lines:
            f.write(ln + "\n")

    tmp = cur_path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        for ln in keep_lines:
            f.write(ln + "\n")
    os.replace(tmp, cur_path)


# ---------------- 步作用域与事务状态 ----------------
class _StepScope:
    # 受控隔离验证能力开关：默认 None（关闭），仅由隔离运行器显式开启并在退出时闭合
    _j7_fact_sink = None

    @classmethod
    @contextlib.contextmanager
    def j7_probe_session(cls, sink):
        if not callable(sink):
            raise ValueError("j7_probe_session 需要可调用的 sink")
        prev = cls._j7_fact_sink
        cls._j7_fact_sink = sink
        try:
            yield
        finally:
            cls._j7_fact_sink = prev

    @classmethod
    def record_random_fact(cls, kind, province):
        if cls._j7_fact_sink is None:
            return
        if _TX is None:
            raise RuntimeError("J7 事实接缝缺少活动事务")
        stack = _TX.get("scope_stack") or []
        if not stack or not isinstance(stack[-1], cls) or stack[-1].k != "random":
            _TX["j7_probe_failed"] = True
            raise RuntimeError("J7 事实接缝只能关联当前 J2 随机步")
        top = stack[-1]
        if top._j7_fact is not None:
            _TX["j7_probe_failed"] = True
            raise RuntimeError("当前 J2 随机步已录入 J7 事实")
        top._j7_fact = {"kind": str(kind), "province": str(province)}

    @classmethod
    def bind_j7_birth(cls, fn):
        """在当前 J2 random 步作用域挂载 J7 出生回调，emit 时回写真实步号。"""
        if _TX is None or not callable(fn):
            return False
        stack = _TX.get("scope_stack") or []
        if not stack or not isinstance(stack[-1], cls) or stack[-1].k != "random":
            return False
        stack[-1]._j7_on_emit = fn
        return True

    def __init__(self, w, k, who="系统", seed=None, dice=None, cause=None, note=None, rk=None, always_emit=False, j7_meta=None):
        self.w = w
        self.k = k
        self.who = who or "系统"
        self.seed = seed
        self.dice_obj = dice
        self.explicit_cause = list(cause) if cause is not None else None
        self.note = note
        self.rk = rk
        self.always_emit = always_emit
        self.id = None
        self.tx = None
        self.seq = None
        self.turn = w.get("turn", 0) if isinstance(w, dict) else 0
        self.date = w.get("date", "") if isinstance(w, dict) else ""
        self.dice = []
        self.cause = []
        self.d = {}
        self.before_snap = None
        self.after_snap = None
        self._dice_start = 0
        self._pre_anchors = {}
        self._emitted_count = 0
        self._j7_fact = None
        self._j7_on_emit = None
        self._j7_meta = copy.deepcopy(j7_meta) if j7_meta is not None else None

    def set_rk(self, ev_name_or_code):
        if not ev_name_or_code or ev_name_or_code in ("无", "无事"):
            self.rk = None
        else:
            self.rk = RANDOM_RK_TABLE.get(ev_name_or_code, "unknown")

    def _compute_cause(self):
        if _TX is None:
            return []
        if self.explicit_cause is not None:
            return _dedup_list(self.explicit_cause)
        if self.k in ("cmd", "init", "baseline", "random", "zou", "tick"):
            return []
        if self.k == "duty":
            c = []
            for ak in ("auto.queue", "auto.duty_q"):
                if _TX["anchors"].get(ak):
                    c.append(_TX["anchors"][ak])
            if _TX.get("cmd_id"):
                c.append(_TX["cmd_id"])
            elif _TX.get("root_anchor"):
                c.append(_TX["root_anchor"])
            return _dedup_list(c)
        if self.k == "edict":
            c = []
            if _TX.get("cmd_id"):
                c.append(_TX["cmd_id"])
            elif _TX.get("root_anchor"):
                c.append(_TX["root_anchor"])
            return _dedup_list(c)
        if self.k == "xiang":
            c = [v for ak, v in _TX["anchors"].items() if ak == "xiang" or ak.startswith("xiang.")]
            if _TX.get("root_anchor"):
                c.append(_TX["root_anchor"])
            return _dedup_list(c)
        if self.k == "zh":
            c = [v for ak, v in _TX["anchors"].items() if ak == "zh" or ak.startswith(("zh.", "cos."))]
            if _TX.get("root_anchor"):
                c.append(_TX["root_anchor"])
            return _dedup_list(c)
        if self.k == "qi":
            c = [v for ak, v in _TX["anchors"].items() if ak == "qi" or ak.startswith("qi.")]
            if _TX.get("root_anchor"):
                c.append(_TX["root_anchor"])
            return _dedup_list(c)
        if self.k == "open":
            open_eids = {
                "active.%s" % e["id"]
                for e in (self.w.get("active") or [])
                if isinstance(e, dict) and e.get("src") == "open" and e.get("id")
            }
            c = [v for ak, v in _TX["anchors"].items() if ak in open_eids]
            if _TX.get("root_anchor"):
                c.append(_TX["root_anchor"])
            return _dedup_list(c)
        if self.k in ("settle", "abm", "forced"):
            c = list(_TX["anchors"].values())
            if _TX.get("root_anchor"):
                c.append(_TX["root_anchor"])
            return _dedup_list(c)
        return []

    def _emit(self, cur_snap, seg_d, seg_dice, force_empty=False):
        if not seg_d and not force_empty:
            return None
        seq = len(_TX["steps"]) + 1
        tx_id = _TX["tx_id"]
        stp_id = "%s.%d" % (tx_id, seq)

        if self._j7_on_emit is not None:
            cb = self._j7_on_emit
            self._j7_on_emit = None
            cb(tx_id, stp_id, seq, _TX.get("root_anchor"))
            cur_snap = snap(self.w)
            seg_d = delta(self.before_snap, cur_snap)

        seg_cause = list(self.cause)
        if self.k == "close" and self.explicit_cause is None:
            c = []
            for path in seg_d:
                ak = match_anchor_prefix(path)
                if ak and ak.startswith("active.") and ak in self._pre_anchors:
                    c.append(self._pre_anchors[ak])
            if _TX.get("settle_id") and not c:
                c.append(_TX["settle_id"])
            if _TX.get("cmd_id"):
                c.append(_TX["cmd_id"])
            if not c and _TX.get("root_anchor"):
                c.append(_TX["root_anchor"])
            seg_cause = _dedup_list(c)

        seg_rk = self.rk
        if self.k == "random" and not seg_rk:
            seg_rk = "unknown"

        rec_obj = _StepScope(
            self.w, self.k, who=self.who, seed=self.seed, dice=None,
            cause=seg_cause, note=self.note, rk=seg_rk, always_emit=self.always_emit,
            j7_meta=self._j7_meta,
        )
        rec_obj.seq = seq
        rec_obj.tx = tx_id
        rec_obj.id = stp_id
        rec_obj.turn = self.turn
        rec_obj.date = self.date
        rec_obj.d = seg_d
        rec_obj.dice = seg_dice
        rec_obj.cause = seg_cause
        rec_obj.after_snap = cur_snap

        _update_anchors_for_step(_TX["anchors"], seg_d, cur_snap, stp_id)
        _TX["steps"].append(rec_obj)
        if self.k in ("cmd", "tick", "duty", "zou") and self.always_emit:
            _TX["cmd_id"] = stp_id
        elif self.k == "cmd" and self.explicit_cause == []:
            _TX["cmd_id"] = stp_id
        elif self.k == "settle":
            _TX["settle_id"] = stp_id

        self.id = stp_id
        self.seq = seq
        self.tx = tx_id
        self.d = seg_d
        self.after_snap = cur_snap
        self._emitted_count += 1
        if self._j7_fact is not None:
            fact = self._j7_fact
            self._j7_fact = None
            sink = _StepScope._j7_fact_sink
            if sink is not None:
                try:
                    sink({
                        "j2_tx_step": stp_id,
                        "tx": tx_id,
                        "seq": seq,
                        "turn": self.turn,
                        "date": self.date,
                        "k": self.k,
                        "rk": seg_rk,
                        "kind": fact["kind"],
                        "province": fact["province"],
                        "record": rec_obj.to_record(),
                    })
                except Exception:
                    if _TX is not None:
                        _TX["j7_probe_failed"] = True
                    raise
        return rec_obj

    def _pause_for_child(self):
        if _TX is None or self.before_snap is None:
            return
        cur_snap = snap(self.w)
        seg_d = delta(self.before_snap, cur_snap)
        seg_dice = list(self.dice_obj.log[self._dice_start:]) if self.dice_obj is not None else []
        force_empty = (self.always_emit or self.k in ("cmd", "init", "baseline")) and self._emitted_count == 0
        self._emit(cur_snap, seg_d, seg_dice, force_empty=force_empty)
        if self.dice_obj is not None:
            self._dice_start = len(self.dice_obj.log)

    def _resume_from_child(self):
        if _TX is None:
            return
        self.before_snap = snap(self.w)
        self._dice_start = len(self.dice_obj.log) if self.dice_obj is not None else 0
        self._pre_anchors = dict(_TX["anchors"])

    def __enter__(self):
        global _TX
        try:
            if _TX is not None:
                stack = _TX.setdefault("scope_stack", [])
                if stack:
                    stack[-1]._pause_for_child()
                self._pre_anchors = dict(_TX["anchors"])
                self.cause = self._compute_cause()
                stack.append(self)
            self.turn = self.w.get("turn", 0) if isinstance(self.w, dict) else 0
            self.date = self.w.get("date", "") if isinstance(self.w, dict) else ""
            self.before_snap = snap(self.w)
            self._dice_start = len(self.dice_obj.log) if self.dice_obj is not None else 0
        except Exception as exc:
            _handle_error(_TX["ev_dir"] if _TX else None, "step_enter", exc)
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        global _TX
        if exc_type is not None:
            _TX = None
            return False
        try:
            if _TX is None:
                return False
            stack = _TX.get("scope_stack")
            if stack and stack[-1] is self:
                stack.pop()
            self.after_snap = snap(self.w)
            seg_d = delta(self.before_snap, self.after_snap)
            seg_dice = list(self.dice_obj.log[self._dice_start:]) if self.dice_obj is not None else []
            force_empty = (self.always_emit or self.k in ("cmd", "init", "baseline")) and self._emitted_count == 0
            self._emit(self.after_snap, seg_d, seg_dice, force_empty=force_empty)
            if stack:
                stack[-1]._resume_from_child()
        except Exception as exc:
            if _TX is not None and _TX.get("j7_probe_failed"):
                _TX = None
                raise
            _handle_error(_TX["ev_dir"] if _TX else None, "step_exit", exc)
        return False

    def fold(self, w, fn):
        """在保持原函数调用顺序不变的前提下，将紧随其后的收尾重算（如 recompute_minxin）折入本步。"""
        global _TX
        s0 = None
        try:
            if _TX is not None and self.id is not None:
                s0 = snap(w)
        except Exception as exc:
            _handle_error(_TX["ev_dir"] if _TX else None, "fold_pre", exc)
        res = fn()
        try:
            if _TX is not None and self.id is not None and s0 is not None:
                s1 = snap(w)
                extra = delta(s0, s1)
                if extra:
                    for p, (ov, nv) in extra.items():
                        if p in self.d:
                            orig_o = self.d[p][0]
                            if _eq_val(orig_o, nv):
                                del self.d[p]
                            else:
                                self.d[p] = [orig_o, nv]
                        else:
                            self.d[p] = [ov, nv]
                    self.after_snap = s1
                    _update_anchors_for_step(_TX["anchors"], extra, s1, self.id)
        except Exception as exc:
            _handle_error(_TX["ev_dir"] if _TX else None, "fold_post", exc)
        return res

    def to_record(self):
        rec = {
            "id": self.id,
            "tx": self.tx,
            "seq": self.seq,
            "turn": self.turn,
            "date": self.date,
            "k": self.k,
            "who": self.who,
            "dice": self.dice,
            "cause": self.cause,
            "d": self.d,
        }
        if self.seed is not None:
            rec["seed"] = str(self.seed)
        if self.k == "random" and self.rk:
            rec["rk"] = self.rk
        if self.note:
            rec["note"] = str(self.note)
        if self._j7_meta is not None:
            rec["j7"] = copy.deepcopy(self._j7_meta)
        return rec


def fold_last(w, fn):
    """在保持原函数调用顺序不变的前提下，将紧随其后的收尾重算折入当前事务的最后一步。"""
    global _TX
    if _TX is not None and _TX["steps"]:
        return _TX["steps"][-1].fold(w, fn)
    return fn()


def set_argv(argv):
    global _LAST_ARGV
    _LAST_ARGV = list(argv) if argv is not None else None


def fmt_act(a):
    parts = ["act", "--type", str(getattr(a, "type", ""))]
    if getattr(a, "target", None):
        parts += ["--target", str(a.target)]
    if getattr(a, "amount", None):
        parts += ["--amount", str(a.amount)]
    if getattr(a, "grain", None):
        parts += ["--grain", str(a.grain)]
    if getattr(a, "troops", None):
        parts += ["--troops", str(a.troops)]
    if getattr(a, "actor", None):
        parts += ["--actor", str(a.actor)]
    return " ".join(parts)


def begin(st, w=None, is_init=False, prev_events=None):
    """开启一笔新事务（在内存中准备锚表与事务号，直到 Store.save 才落盘）。"""
    global _TX
    ev_dir = _ev_dir_of(st)
    try:
        if is_init:
            _TX = {
                "ev_dir": ev_dir,
                "is_init": True,
                "prev_events": os.path.basename(prev_events) if prev_events else None,
                "tx_seq": 1,
                "tx_id": "T000001",
                "root_anchor": "T000001.1",
                "anchors": {},
                "orig_anchors": {},
                "recent": [],
                "pending_baseline": None,
                "steps": [],
                "scope_stack": [],
                "cmd_id": None,
                "settle_id": None,
            }
            return

        idx = _load_index(ev_dir)
        if idx is not None:
            tx_seq = int(idx.get("tx_seq", 0)) + 1
            anchors = dict(idx.get("anchors") or {})
            _TX = {
                "ev_dir": ev_dir,
                "is_init": False,
                "tx_seq": tx_seq,
                "tx_id": "T%06d" % tx_seq,
                "root_anchor": idx.get("root_anchor"),
                "anchors": anchors,
                "orig_anchors": dict(anchors),
                "recent": list(idx.get("recent") or []),
                "pending_baseline": None,
                "steps": [],
                "scope_stack": [],
                "cmd_id": None,
                "settle_id": None,
            }
        else:
            # 旧档尚无 events/index.json：先在内存构造 baseline（T000001.1），当前事务从 T000002 起
            if w is None and os.path.exists(st.path):
                with open(st.path, encoding="utf-8") as f:
                    w = json.load(f)
            base_snap = snap(w) if isinstance(w, dict) else Snap()
            base_id = "T000001.1"
            anchors = extract_anchors_from_snap(base_snap, base_id)
            baseline_rec = {
                "id": base_id,
                "tx": "T000001",
                "seq": 1,
                "turn": w.get("turn", 0) if isinstance(w, dict) else 0,
                "date": w.get("date", "") if isinstance(w, dict) else "",
                "k": "baseline",
                "who": "系统",
                "dice": [],
                "cause": [],
                "d": {},
                "note": "截至升级时的状态",
            }
            _TX = {
                "ev_dir": ev_dir,
                "is_init": False,
                "tx_seq": 2,
                "tx_id": "T000002",
                "root_anchor": base_id,
                "anchors": anchors,
                "orig_anchors": dict(anchors),
                "recent": [],
                "pending_baseline": baseline_rec,
                "steps": [],
                "scope_stack": [],
                "cmd_id": None,
                "settle_id": None,
            }
    except Exception as exc:
        _TX = None
        _handle_error(ev_dir, "begin", exc)


def abort():
    """取消当前未落盘的事务（用于验证无变更后放弃写盘的分支）。"""
    global _TX
    _TX = None


def cmd_step(w, who="皇上", note=None, k="cmd"):
    """登记本事务（或本旬）的根步（默认 k='cmd'，d 为空也必须落盘），返回其步 id。"""
    global _TX
    if _TX is None:
        return None
    try:
        cmd_note = note if note is not None else (" ".join(_LAST_ARGV) if _LAST_ARGV else "")
        with step(w, k, who=who, cause=[], note=cmd_note, always_emit=True) as stp:
            pass
        return stp.id
    except Exception as exc:
        _handle_error(_TX["ev_dir"] if _TX else None, "cmd_step", exc)
        return None


def step(w, k, who="系统", seed=None, dice=None, cause=None, note=None, rk=None, always_emit=False, j7_meta=None):
    return _StepScope(w, k, who=who, seed=seed, dice=dice, cause=cause, note=note, rk=rk, always_emit=always_emit, j7_meta=j7_meta)


def _prev_seqs(ev_dir):
    if not os.path.isdir(ev_dir):
        return []
    seqs = []
    for name in os.listdir(ev_dir):
        if name.startswith("prev-") and name[5:].isdigit() and os.path.isdir(os.path.join(ev_dir, name)):
            seqs.append(int(name[5:]))
    return sorted(seqs)


def archive_prev_events_on_force_init(st):
    """init --force 时若 events/ 已存在，将其移入 events/prev-<下一个序号>/（不删历史）。"""
    ev_dir = _ev_dir_of(st)
    try:
        if not os.path.isdir(ev_dir):
            return None
        entries = [name for name in os.listdir(ev_dir) if not name.startswith("prev-")]
        if not entries:
            return None
        seqs = _prev_seqs(ev_dir)
        next_seq = (seqs[-1] + 1) if seqs else 1
        prev_dir = os.path.join(ev_dir, "prev-%d" % next_seq)
        os.makedirs(prev_dir, exist_ok=True)
        for name in entries:
            shutil.move(os.path.join(ev_dir, name), os.path.join(prev_dir, name))
        return prev_dir
    except Exception as exc:
        _handle_error(ev_dir, "archive_prev", exc)
        return None


def commit_save(st, old_bytes, new_w, backup=True):
    """在 Store.save 写完 world.json 后调用：核对残差、写 cur.jsonl、做滚动归档、更新 index.json。
    backup 为 Store.save 本次是否留了备份；未留备份的事务在 recent 中记 nobk，撤销匹配时跳过。"""
    global _TX
    ev_dir = _ev_dir_of(st)
    try:
        # 1.若是 init（或无旧档）
        if (_TX is not None and _TX.get("is_init")) or (old_bytes is None and _TX is None):
            s_new = snap(new_w)
            init_id = "T000001.1"
            init_d = {k: [None, copy.deepcopy(v)] for k, v in s_new.items()}
            init_rec = {
                "id": init_id,
                "tx": "T000001",
                "seq": 1,
                "turn": new_w.get("turn", 0),
                "date": new_w.get("date", ""),
                "k": "init",
                "who": "系统",
                "dice": [],
                "cause": [],
                "d": init_d,
            }
            anchors = extract_anchors_from_snap(s_new, init_id)
            pre_hash = hashlib.sha256(old_bytes).hexdigest()[:16] if old_bytes else ""
            prev_anchors = {k: None for k in anchors}
            _append_cur(ev_dir, [init_rec])
            idx = {
                "tx_seq": 1,
                "root_anchor": init_id,
                "anchors": anchors,
                "recent": [{
                    "tx": "T000001",
                    "pre": pre_hash,
                    "prev_anchors": prev_anchors,
                    "voided": False,
                }],
            }
            # 来源随这笔 init 的 pre 一起保留；撤销封存的新局不能充当重开前的旧局。
            if _TX and _TX.get("prev_events"):
                idx["recent"][0]["prev_events"] = _TX["prev_events"]
            _save_index(ev_dir, idx)
            _TX = None
            return

        # 2. 常规保存：若外部直接调用 st.save 而未提前 begin，自动补建 _TX
        old_w = json.loads(old_bytes.decode("utf-8")) if old_bytes else {}
        if _TX is None or _TX.get("ev_dir") != ev_dir:
            begin(st, old_w, is_init=False)

        tx_before = snap(old_w)
        tx_after = snap(new_w)

        res_d = compute_residual(tx_before, tx_after, _TX["steps"])
        if res_d:
            seq = len(_TX["steps"]) + 1
            res_id = "%s.%d" % (_TX["tx_id"], seq)
            res_cause = []
            if _TX.get("cmd_id"):
                res_cause.append(_TX["cmd_id"])
            elif _TX.get("root_anchor"):
                res_cause.append(_TX["root_anchor"])
            res_step = _StepScope(new_w, "residual", who="系统", cause=res_cause)
            res_step.id = res_id
            res_step.tx = _TX["tx_id"]
            res_step.seq = seq
            res_step.turn = new_w.get("turn", 0)
            res_step.date = new_w.get("date", "")
            res_step.d = res_d
            res_step.after_snap = tx_after
            _update_anchors_for_step(_TX["anchors"], res_d, tx_after, res_id)
            _TX["steps"].append(res_step)

        records_to_write = []
        if _TX.get("pending_baseline") is not None:
            records_to_write.append(_TX["pending_baseline"])
        for stp in _TX["steps"]:
            records_to_write.append(stp.to_record())

        _append_cur(ev_dir, records_to_write)
        latest_turn = records_to_write[-1]["turn"] if records_to_write else new_w.get("turn", 0)
        rotate_if_needed(ev_dir, current_turn=latest_turn)

        orig_anchors = _TX["orig_anchors"]
        cur_anchors = _TX["anchors"]
        prev_anchors = {}
        for k in sorted(set(orig_anchors) | set(cur_anchors)):
            if orig_anchors.get(k) != cur_anchors.get(k):
                prev_anchors[k] = orig_anchors.get(k)

        pre_hash = hashlib.sha256(old_bytes).hexdigest()[:16] if old_bytes else ""
        recent = list(_TX["recent"])
        entry = {
            "tx": _TX["tx_id"],
            "pre": pre_hash,
            "prev_anchors": prev_anchors,
            "voided": False,
        }
        if not backup:
            # 本事务写盘时未留备份：undo 拷回的备份不可能是它的写前快照，匹配时跳过
            entry["nobk"] = True
        recent.append(entry)
        if len(recent) > MAX_RECENT:
            recent = recent[-MAX_RECENT:]

        idx = {
            "tx_seq": _TX["tx_seq"],
            "root_anchor": _TX["root_anchor"],
            "anchors": cur_anchors,
            "recent": recent,
        }
        _save_index(ev_dir, idx)
    except Exception as exc:
        _handle_error(ev_dir, "commit_save", exc)
    finally:
        _TX = None


def _find_void_match(recent, h):
    """找最近一条 pre == h 且未作废的事务的下标。
    优先取写盘时留过备份的事务（无 nobk）：未留备份的事务其写前快照不在 backups/ 里，
    与它同 pre 的较早事务才是这份备份的主人；都没有时退回取最近一条同 pre 的事务。"""
    fallback = None
    for i in range(len(recent) - 1, -1, -1):
        r = recent[i]
        if r.get("voided") or r.get("pre") != h:
            continue
        if not r.get("nobk"):
            return i
        if fallback is None:
            fallback = i
    return fallback


def _void_from(ev_dir, idx, found_idx):
    recent = idx.get("recent") or []
    to_void = [entry for entry in recent[found_idx:] if not entry.get("voided")]
    anchors = dict(idx.get("anchors") or {})
    for entry in reversed(to_void):
        for ak, old_val in (entry.get("prev_anchors") or {}).items():
            if old_val is None:
                anchors.pop(ak, None)
            else:
                anchors[ak] = old_val

    void_records = []
    for entry in to_void:
        entry["voided"] = True
        void_records.append({"void": entry["tx"], "by": "undo"})

    _append_cur(ev_dir, void_records)
    idx["anchors"] = anchors
    _save_index(ev_dir, idx)


def record_undo(st):
    """在 cmd_undo 恢复备份后调用：按当前 world.json 的 sha256 前 16 位作废事务并逆序回滚锚表。
    仅当本次撤销命中的事务就是当前 init（T000001）且 h 非空时，才把当前 events/ 挪成 prev-<下一个序号>/，
    将该 init 事务记载的重开前来源挪回 events/。
    """
    global _TX
    _TX = None
    ev_dir = _ev_dir_of(st)
    try:
        idx = _load_index(ev_dir)
        if idx is None:
            return
        with open(st.path, "rb") as f:
            h = hashlib.sha256(f.read()).hexdigest()[:16]

        recent = idx.get("recent") or []
        found_idx = _find_void_match(recent, h)

        if found_idx is not None and recent[found_idx].get("tx") == "T000001" and h != "":
            init_entry = recent[found_idx]
            _void_from(ev_dir, idx, found_idx)
            source = init_entry.get("prev_events")
            if source:
                seqs = _prev_seqs(ev_dir)
                next_seq = (seqs[-1] + 1) if seqs else 1
                entries = [name for name in os.listdir(ev_dir) if not name.startswith("prev-")]
                new_prev_dir = os.path.join(ev_dir, "prev-%d" % next_seq)
                os.makedirs(new_prev_dir, exist_ok=True)
                for name in entries:
                    shutil.move(os.path.join(ev_dir, name), os.path.join(new_prev_dir, name))
                old_prev_dir = os.path.join(ev_dir, source)
                for name in os.listdir(old_prev_dir):
                    shutil.move(os.path.join(old_prev_dir, name), os.path.join(ev_dir, name))
                os.rmdir(old_prev_dir)
            return

        if found_idx is None:
            _append_cur(ev_dir, [{"void_unknown": h}])
            os.makedirs(ev_dir, exist_ok=True)
            err_path = os.path.join(ev_dir, "errors.jsonl")
            with open(err_path, "a", encoding="utf-8") as f:
                f.write(_dumps_line({"k": "evlog_error", "where": "undo", "err": "void_unknown:" + h}) + "\n")
            return

        _void_from(ev_dir, idx, found_idx)
    except Exception as exc:
        _handle_error(ev_dir, "record_undo", exc)


# ---------------- 读取与起居注核对工具（供测试与后续模块调用） ----------------
def read_all_lines(st_or_dir):
    """按时间顺序读取 arch-*.jsonl + cur.jsonl 的全部原始 JSON 对象。"""
    ev_dir = _ev_dir_of(st_or_dir)
    if not os.path.isdir(ev_dir):
        return []
    files = arch_files(ev_dir)
    cur_path = os.path.join(ev_dir, "cur.jsonl")
    if os.path.exists(cur_path):
        files.append(cur_path)
    out = []
    for p in files:
        with open(p, encoding="utf-8") as f:
            for ln in f:
                ln = ln.strip()
                if ln:
                    out.append(json.loads(ln))
    return out


def read_steps(st_or_dir, include_voided=True):
    """读取全部步记录，并根据 void 行及 index.json 标注每步的 voided 布尔字段。"""
    ev_dir = _ev_dir_of(st_or_dir)
    raw = read_all_lines(st_or_dir)
    voided_txs = set()
    for obj in raw:
        if "void" in obj:
            voided_txs.add(obj["void"])
    idx = _load_index(ev_dir)
    if idx:
        for entry in idx.get("recent") or []:
            if entry.get("voided"):
                voided_txs.add(entry.get("tx"))

    steps = []
    for obj in raw:
        if "id" in obj and "k" in obj:
            cp = dict(obj)
            cp["voided"] = cp.get("tx") in voided_txs
            if include_voided or not cp["voided"]:
                steps.append(cp)
    return steps


def j7_current_tx_info():
    """返回当前活动 J2 事务的 (tx_id, root_anchor, ev_dir)；无活动事务返回 None。"""
    if _TX is None:
        return None
    return {
        "tx_id": _TX.get("tx_id"),
        "root_anchor": _TX.get("root_anchor"),
        "ev_dir": _TX.get("ev_dir"),
    }


def j7_verify_tx_alive(
    tx_id,
    step_id,
    root_anchor=None,
    expected_k=None,
    expected_rk=None,
    expected_prov=None,
    expected_turn=None,
    expected_episode_key=None,
):
    """核验 J7 引用的 J2 事务、步号、步骤角色、来源与 episode 归属是否真实有效且未作废。"""
    if _TX is None:
        return False, "missing_tx"
    if not tx_id or not step_id or not isinstance(tx_id, str) or not isinstance(step_id, str):
        return False, "missing_j2_ref"
    if root_anchor is not None and _TX.get("root_anchor") != root_anchor:
        return False, "root_anchor_mismatch"

    def _match_fields(k, rk, turn, d_obj, j7_meta):
        if expected_k is not None and k != expected_k:
            return False, "role_mismatch"
        if expected_rk is not None and rk != expected_rk:
            return False, "rk_mismatch"
        if expected_turn is not None and turn != expected_turn:
            return False, "turn_mismatch"
        if expected_k == "random" and expected_prov is not None:
            d_dict = d_obj if isinstance(d_obj, dict) else {}
            zai_key = "flags.zai.%s" % expected_prov
            has_zai = zai_key in d_dict and isinstance(d_dict[zai_key], list) and len(d_dict[zai_key]) >= 2 and d_dict[zai_key][1] == 3
            ep_key_path = "j7.active.%s.episodeKey" % expected_prov
            act_path = "j7.active.%s" % expected_prov
            ep_in_d = None
            if ep_key_path in d_dict and isinstance(d_dict[ep_key_path], list) and len(d_dict[ep_key_path]) >= 2:
                ep_in_d = d_dict[ep_key_path][1]
            elif act_path in d_dict and isinstance(d_dict[act_path], list) and len(d_dict[act_path]) >= 2 and isinstance(d_dict[act_path][1], dict):
                ep_in_d = d_dict[act_path][1].get("episodeKey")
            if expected_episode_key is not None and ep_in_d is not None and ep_in_d != expected_episode_key:
                return False, "episode_mismatch"
            if not has_zai and ep_in_d is None:
                return False, "disaster_fact_missing"
        if expected_k == "j7_gap":
            if not isinstance(j7_meta, dict) or j7_meta.get("kind") != "j7_gap":
                return False, "j7_meta_mismatch"
            if expected_prov is not None and j7_meta.get("prov") != expected_prov:
                return False, "prov_mismatch"
            if expected_episode_key is not None and j7_meta.get("episodeKey") != expected_episode_key:
                return False, "episode_mismatch"
        return True, None

    if tx_id == _TX.get("tx_id"):
        for s in (_TX.get("steps") or []):
            if s.id == step_id:
                return _match_fields(s.k, s.rk, s.turn, s.d, getattr(s, "_j7_meta", None))
        return False, "step_not_found"
    ev_dir = _TX.get("ev_dir")
    if not ev_dir or not os.path.isdir(ev_dir):
        return False, "missing_ev_dir"
    all_steps = read_steps(os.path.dirname(ev_dir), include_voided=True)
    for obj in all_steps:
        if obj.get("id") == step_id and obj.get("tx") == tx_id:
            if obj.get("voided"):
                return False, "voided"
            return _match_fields(obj.get("k"), obj.get("rk"), obj.get("turn"), obj.get("d"), obj.get("j7"))
    return False, "step_not_found"


_FLAT_STATIC_MAP = {
    "太仓": "tc",
    "内帑": "nt",
    "太仓粮": "grain",
    "民心": "minxin",
    "北虏": "beilu",
    "倭寇": "wokou",
    "党争": "dang",
    "京营": "army.jingying",
    "宣大兵": "army.xuanda",
    "蓟镇兵": "army.jizhen",
    "新军": "army.newarmy",
    "空额": "army.kongE",
    "势·内阁": "fac.neige",
    "势·司礼监": "fac.silijian",
    "势·都察院": "fac.duchayuan",
    "势·锦衣卫": "fac.jinyiwei",
    "势·内廷": "fac.neiwan",
}

_PROVS = ("北直隶", "浙江", "宣大", "其余诸省")
_PROV_SUFFIX = {"民心": "min", "存粮": "grain", "税额": "tax", "人口": "pop"}


def flat_key_to_path(flat_key):
    """将 sim.flatten(w) 的中文键名映射为 events/ 的 json_path。"""
    if flat_key in _FLAT_STATIC_MAP:
        return _FLAT_STATIC_MAP[flat_key]
    for pv in _PROVS:
        if flat_key == pv + "乡兵练成":
            return "xiang.units.%s.ready" % pv
        if flat_key == pv + "乡兵":
            return "xiang.units.%s.total" % pv
        if flat_key.startswith(pv):
            suf = flat_key[len(pv):]
            if suf in _PROV_SUFFIX:
                return "prov.%s.%s" % (pv, _PROV_SUFFIX[suf])
    if flat_key.endswith("忠") and len(flat_key) > 1:
        return "loy.%s.0" % flat_key[:-1]
    if flat_key.endswith("好") and len(flat_key) > 1:
        return "loy.%s.1" % flat_key[:-1]
    if flat_key.startswith("E") and (flat_key.endswith("进度") or flat_key.endswith("势")):
        # E01马价银案进度 -> active.E01.p ; E07宗藩叛乱势 -> active.E07.s
        i = 1
        while i < len(flat_key) and flat_key[i].isdigit():
            i += 1
        eid = flat_key[:i]
        field = "p" if flat_key.endswith("进度") else "s"
        return "active.%s.%s" % (eid, field)
    return None


def _parse_scalar(s):
    s = s.strip()
    try:
        if "." in s:
            return float(s)
        return int(s)
    except ValueError:
        return s


def _apply_xiang_leaf_delta(units_state, leaf_d):
    for p, (_, nv) in leaf_d.items():
        if not p.startswith("xiang.units."):
            continue
        parts = p[len("xiang.units."):].split(".")
        if len(parts) != 3 or not parts[1].isdigit():
            continue
        pv, idx, field = parts[0], int(parts[1]), parts[2]
        if nv is None:
            pv_map = units_state.get(pv)
            if pv_map and idx in pv_map:
                pv_map[idx].pop(field, None)
                if not pv_map[idx]:
                    pv_map.pop(idx, None)
                if not pv_map:
                    units_state.pop(pv, None)
        else:
            units_state.setdefault(pv, {}).setdefault(idx, {})[field] = nv


def _xiang_prov_totals(units_state, pv):
    pv_map = units_state.get(pv)
    if not pv_map:
        return None, None
    batches = [b for b in pv_map.values() if b]
    if not batches:
        return None, None
    tot = round(sum(float(b.get("n", 0)) for b in batches) + 1e-9, 2)
    rdy = round(sum(float(b.get("n", 0)) for b in batches if float(b.get("left", 0)) <= 0) + 1e-9, 2)
    return tot, rdy


def verify_log_against_events(st_or_dir):
    """设计卡 2.6 / 实施卡 §4.10：解析 log.md 里 act / open / tick（空旬）行的「键 旧→新」片段，
    在同旬对应事务/步组的 events/ 记录里核对路径与前后值一致（含 [省]乡兵、[省]乡兵练成）。
    返回不一致详情列表（空列表表示全部一致）。
    """
    base = st_or_dir if isinstance(st_or_dir, str) else st_or_dir.dir
    log_path = os.path.join(base, "log.md")
    if not os.path.exists(log_path):
        return []

    with open(log_path, encoding="utf-8") as f:
        log_lines = [ln.strip() for ln in f if ln.strip() and not ln.startswith("#")]

    # 收集所有推进旬行（act / open：>=4 段；tick 空旬：3 段；均含｜事件：）
    act_log_entries = []
    for ln in log_lines:
        if not ln.startswith("- R") or "｜事件：" not in ln:
            continue
        left, _ = ln.split("｜事件：", 1)
        segs = left.split("｜")
        if len(segs) < 3:
            continue
        head = segs[0]  # "- R1 嘉靖元年正月上旬"
        head_parts = head[3:].split(" ", 1)
        r_turn = int(head_parts[0])
        start_date = head_parts[1] if len(head_parts) > 1 else ""
        chg_str = segs[-1].strip()
        act_log_entries.append((r_turn - 1, start_date, chg_str, ln))

    raw_lines = read_all_lines(base)
    units_state = {}
    active_tx_starts = []
    step_pre_units = {}
    step_post_units = {}
    tx_order = []
    tx_steps = {}

    for obj in raw_lines:
        if "void" in obj:
            vtx = obj["void"]
            for i, (atx, snap_u) in enumerate(active_tx_starts):
                if atx == vtx:
                    units_state = copy.deepcopy(snap_u)
                    del active_tx_starts[i:]
                    break
            continue
        if "id" in obj and "k" in obj:
            tx = obj["tx"]
            if tx not in tx_steps:
                tx_order.append(tx)
                tx_steps[tx] = []
            if not active_tx_starts or active_tx_starts[-1][0] != tx:
                active_tx_starts.append((tx, copy.deepcopy(units_state)))
            sid = obj["id"]
            step_pre_units[sid] = copy.deepcopy(units_state)
            leaf_d = _expand_leaf_delta(obj.get("d") or {})
            _apply_xiang_leaf_delta(units_state, leaf_d)
            step_post_units[sid] = copy.deepcopy(units_state)
            tx_steps[tx].append(obj)

    # 按每旬推进拆组（兼容 _advance xun_per_tick > 1 的多旬合在同一事务内）
    act_txs = []
    for tx in tx_order:
        stps = tx_steps[tx]
        if not any(s["k"] == "settle" for s in stps):
            continue
        groups = []
        cur = []
        for s in stps:
            if s["k"] in ("cmd", "tick") and cur:
                groups.append(cur)
                cur = [s]
            else:
                cur.append(s)
        if cur:
            groups.append(cur)
        for g in groups:
            if any(s["k"] == "settle" for s in g):
                act_txs.append((tx, g))

    mismatches = []
    if len(act_log_entries) != len(act_txs):
        mismatches.append("推进日志行数(%d) 与含 settle 的步组数(%d) 不一致" % (len(act_log_entries), len(act_txs)))
        return mismatches

    for (exp_turn, exp_date, chg_str, raw_ln), (tx, stps) in zip(act_log_entries, act_txs):
        if stps[0]["turn"] != exp_turn:
            mismatches.append("%s 回合不符: log=%d vs ev=%d" % (tx, exp_turn, stps[0]["turn"]))
            continue
        if not chg_str:
            continue

        # 合成该推进旬所有步的叶级变化 [首步 old, 末步 new]
        tx_composed = {}
        for s in stps:
            leaf_d = _expand_leaf_delta(s.get("d") or {})
            for p, (ov, nv) in leaf_d.items():
                if p not in tx_composed:
                    tx_composed[p] = [ov, nv]
                else:
                    tx_composed[p][1] = nv

        # 合成 [省]乡兵 与 [省]乡兵练成 的旬前后合计数
        u_pre = step_pre_units.get(stps[0]["id"], {})
        u_post = step_post_units.get(stps[-1]["id"], {})
        for pv in _PROVS:
            t0, r0 = _xiang_prov_totals(u_pre, pv)
            t1, r1_ = _xiang_prov_totals(u_post, pv)
            if not _eq_val(t0, t1):
                tx_composed["xiang.units.%s.total" % pv] = [t0, t1]
            if not _eq_val(r0, r1_):
                tx_composed["xiang.units.%s.ready" % pv] = [r0, r1_]

        for item in chg_str.split("；"):
            item = item.strip()
            if not item or " " not in item:
                continue
            k_cn, v_desc = item.split(" ", 1)
            path = flat_key_to_path(k_cn)
            if not path:
                mismatches.append("%s 无法映射字段名: %s (%s)" % (tx, k_cn, item))
                continue

            if v_desc == "销":
                if path not in tx_composed or tx_composed[path][1] is not None:
                    mismatches.append("%s 字段 %s(%s) 期望销，实际 %r" % (tx, k_cn, path, tx_composed.get(path)))
            elif v_desc.startswith("新:"):
                exp_new = _parse_scalar(v_desc[2:])
                if path not in tx_composed or not _eq_val(tx_composed[path][1], exp_new):
                    mismatches.append("%s 字段 %s(%s) 期望新:%r，实际 %r" % (tx, k_cn, path, exp_new, tx_composed.get(path)))
            elif "→" in v_desc:
                old_s, rest = v_desc.split("→", 1)
                new_s = rest.split("(", 1)[0]
                exp_old = _parse_scalar(old_s)
                exp_new = _parse_scalar(new_s)
                if path not in tx_composed:
                    mismatches.append("%s 缺少路径 %s(%s)，log 为 %s" % (tx, path, k_cn, item))
                else:
                    act_old, act_new = tx_composed[path]
                    if not (_eq_val(act_old, exp_old) and _eq_val(act_new, exp_new)):
                        mismatches.append(
                            "%s 路径 %s(%s) 前后值不符: log=[%r, %r] vs ev=[%r, %r]"
                            % (tx, path, k_cn, exp_old, exp_new, act_old, act_new)
                        )
    return mismatches
