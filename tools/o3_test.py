"""O3 实测（调模型）：正式存档拷贝上依次下 开海/选秀/修宫殿/迁都（廷议）/准迁都；再测缓存一致与撤回重下。用法：o3_test.py out.json"""
import sys, os, json, shutil, subprocess, time, hashlib, tempfile
DEV = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."); LIVE = "/workspace/xchao-sim"
def mk():
    d = tempfile.mkdtemp(prefix="o3-")
    for f in ("world.json", "log.md", "abm_state.npz"): shutil.copy2(os.path.join(LIVE, f), d)
    for f in ("sim.py", "socsim.py", "play.py", "openedict.py", "opennorm.py"): shutil.copy2(os.path.join(DEV, f), d)
    return d
def H(d): return hashlib.sha256(open(os.path.join(d, "world.json"), "rb").read()).hexdigest()
def play(d, ed):
    t0 = time.time(); p = subprocess.run([sys.executable, "sim.py", "play", "--json", ed], cwd=d, capture_output=True, text=True, timeout=400)
    try: o = json.loads(p.stdout)
    except ValueError: o = {"raw": p.stdout[-800:], "stderr": p.stderr[-800:]}
    return {"edict": ed, "rc": p.returncode, "wall_s": round(time.time() - t0, 2), "out": o}
runs = []; d = mk()
for kind, ed in (sys.argv[2:] and [] or []) or [("开海", "开海禁，许浙闽通商"), ("选秀", "选淑女充实后宫"), ("修宫殿", "重修三大殿"),
                                           ("迁都·廷议", "迁都南京"), ("迁都·准行", "准迁都南京")]:
    r = play(d, ed); r["kind"] = kind; runs.append(r)
    o = r["out"]; print(kind, r["rc"], r["wall_s"], o.get("命令", {}).get("解析"), o.get("旬报来源"), o.get("错误", ""), (o.get("usage_total") or {}))
# 一致性：新拷贝下同旨（异写）→ 命中缓存？（缓存在各拷贝目录：把 d 的缓存带过去）
d2 = mk()
if os.path.exists(os.path.join(d, "open_cache.json")): shutil.copy2(os.path.join(d, "open_cache.json"), d2)
r = play(d2, "开放海禁，许浙闽通商。"); r["kind"] = "一致性·异写命中缓存"; runs.append(r)
d3 = mk()
if os.path.exists(os.path.join(d, "open_cache.json")): shutil.copy2(os.path.join(d, "open_cache.json"), d3)
r3 = play(d3, "开海禁，许浙闽通商")
same = H(d2) == H(d3)
r3["kind"] = "一致性·同旨再下"; r3["same_world_as_prev"] = same; runs.append(r3)
print("缓存：", runs[-2]["out"].get("命令", {}).get("解析"), runs[-1]["out"].get("命令", {}).get("解析"), "两拷贝 world 相同：", same)
# 撤回后再下同旨 → 同一结果
h_before = H(d3); subprocess.run([sys.executable, "sim.py", "undo"], cwd=d3, capture_output=True); r4 = play(d3, "开海禁，许浙闽通商")
r4["kind"] = "一致性·撤回重下"; r4["same_world"] = H(d3) == h_before; runs.append(r4); print("撤回重下 world 相同：", r4["same_world"], r4["out"].get("命令", {}).get("解析"))
json.dump({"dir": d, "runs": runs, "cache": json.load(open(os.path.join(d, "open_cache.json"), encoding="utf-8")) if os.path.exists(os.path.join(d, "open_cache.json")) else {}}, open(sys.argv[1], "w"), ensure_ascii=False, indent=1)
