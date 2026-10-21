"""play 旬报改版实测：在 <base> 的拷贝上依次下 8 道旨意（原 5 组），记录输出/用时/用量。用法：play_test.py <base目录> <out.json>"""
import sys, os, json, shutil, subprocess, time, hashlib, tempfile
DEV = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
base, outf = sys.argv[1], sys.argv[2]
d = tempfile.mkdtemp(prefix="playtest-"); shutil.copytree(base, d, dirs_exist_ok=True)
for f in ("sim.py", "socsim.py", "play.py"): shutil.copy2(os.path.join(DEV, f), d)
E = [("拨款·工程", "拨银三十万两修宣府烽堠"), ("赈灾", "北直隶春荒，着户部发银十万两、粮十万石赈济"), ("查案", "着温若兰速查马价银案，务得实情"),
     ("出兵平叛", "宗藩作乱，命兵部发京营两万平之，给饷四万两"), ("状态", "国势如何"), ("撤回", "收回成命"),
     ("无效·不在五类", "朕欲开海通商，再选秀女充实后宫"), ("含糊", "那件事速速办了")]
def h(): return hashlib.sha256(open(os.path.join(d, "world.json"), "rb").read()).hexdigest()
runs = []
for kind, ed in E:
    h0 = h(); t0 = time.time()
    p = subprocess.run([sys.executable, "sim.py", "play", "--json", ed], cwd=d, capture_output=True, text=True, timeout=200)
    try: o = json.loads(p.stdout)
    except ValueError: o = {"raw": p.stdout}
    runs.append({"kind": kind, "edict": ed, "rc": p.returncode, "wall_s": round(time.time() - t0, 2), "out": o, "stderr": p.stderr[-500:], "world_changed": h() != h0})
    print(kind, p.returncode, o.get("旬报来源"), o.get("旬报不合格", ""), round(time.time() - t0, 1), "s")
json.dump({"dir": d, "runs": runs}, open(outf, "w"), ensure_ascii=False, indent=1)
