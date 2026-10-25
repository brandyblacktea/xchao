"""Z0–Z5 检查共用：在正式存档拷贝（只读取线上 world/log/npz）上装开发版代码。"""
import os, sys, json, shutil, subprocess, tempfile, hashlib
DEV = os.path.dirname(os.path.dirname(os.path.abspath(__file__))); LIVE = __import__("os").environ.get("XCHAO_TEST_BASE", "/workspace/xchao-sim-archive/20261022-120810")  # 线上 12:08 已开 auto，测试以 A 上线前快照为底
CODE = ("sim.py", "socsim.py", "play.py", "openedict.py", "opennorm.py", "zonghui.py") + (("auto.py",) if os.path.exists(os.path.join(DEV, "auto.py")) else ()) + (("qi.py",) if os.path.exists(os.path.join(DEV, "qi.py")) else ()) + (("shangci.py",) if os.path.exists(os.path.join(DEV, "shangci.py")) else ()) + (("xiangbing.py",) if os.path.exists(os.path.join(DEV, "xiangbing.py")) else ())
OK = [True]
def chk(c, m):
    OK[0] &= bool(c); print(("✓ " if c else "✗ ") + m); return c
def mk(prefix="z-", abm=True):
    d = tempfile.mkdtemp(prefix=prefix)
    for f in ("world.json", "log.md") + (("abm_state.npz",) if abm else ()): shutil.copy2(os.path.join(LIVE, f), d); os.chmod(os.path.join(d, f), 0o644)  # 冻结底本只读，拷贝须可写
    if not abm:
        w = json.load(open(os.path.join(d, "world.json"), encoding="utf-8")); w.pop("abm", None); w.pop("soc", None)
        open(os.path.join(d, "world.json"), "w", encoding="utf-8").write(json.dumps(w, ensure_ascii=False))
    for f in CODE: shutil.copy2(os.path.join(DEV, f), d)
    return d
def cli(d, *a, env=None):
    p = subprocess.run([sys.executable, "sim.py"] + list(a), cwd=d, capture_output=True, text=True, env=dict(os.environ, **(env or {})), timeout=600)
    return p.returncode, p.stdout, p.stderr
def W(d): return json.load(open(os.path.join(d, "world.json"), encoding="utf-8"))
def H(d, f="world.json"): return hashlib.sha256(open(os.path.join(d, f), "rb").read()).hexdigest()
def J(s):
    try: return json.loads(s)
    except ValueError: return {}
