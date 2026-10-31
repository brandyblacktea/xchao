"""只在临时合成存档中复核 PR44/45 的引擎行为断言，不连接数据库。"""
import base64
import contextlib
import importlib.util
import io
import json
import pathlib
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import sim
import auto

with tempfile.TemporaryDirectory(prefix='xchao-doc-review-') as tmp:
    root = pathlib.Path(tmp)
    world_path = root / 'world.json'
    subprocess.run([sys.executable, str(ROOT / 'sim.py'), '--world', str(world_path), 'init', '--force'], check=True, capture_output=True)
    st = sim.Store(str(world_path))
    w = st.load()
    w['auto'] = auto.new_auto()
    slot = '2026-10-31'
    w['auto']['last_kind'] = 'act'
    w['auto']['last_adv'] = {'date': slot, 'kind': 'act', 'turn': w['turn'], 'at': '2026-10-31T00:00:00'}
    who = next(iter(sim.roster_map(w)))
    w['auto']['defer'] = [{'to': who, 'lvl': 2, 'id': 'doc-review-e1', 'kind': '事件'}]
    st.save(w, backup=False)
    st.backup()
    before = world_path.read_bytes()
    backups_before = len(st.backups())
    out = subprocess.run([sys.executable, str(ROOT / 'sim.py'), '--world', str(world_path), 'tick', '--slot', slot], capture_output=True, text=True)
    assert out.returncode == 0, out.stderr
    after = st.load()
    changed = before != world_path.read_bytes()
    record = json.loads((root / 'ticks.jsonl').read_text().splitlines()[-1])
    assert record['r'] == '已由旨意推进'
    assert changed
    print(json.dumps({'case': 'B_skip_edict', 'returncode': out.returncode, 'tick_result': record['r'], 'same_turn': w['turn'] == after['turn'], 'world_bytes_changed': changed, 'defer_before': len(w['auto']['defer']), 'defer_after': len(after['auto']['defer']), 'backups_added': len(st.backups()) - backups_before}, ensure_ascii=False))

    undo = subprocess.run([sys.executable, str(ROOT / 'sim.py'), '--world', str(world_path), 'undo'], capture_output=True, text=True)
    assert undo.returncode == 0, undo.stderr
    print(json.dumps({'case': 'B_skip_then_undo', 'returncode': undo.returncode, 'accepted_without_force': True}, ensure_ascii=False))

    spec = importlib.util.spec_from_file_location('doc_review_authority', ROOT / 'api/org/authority_change.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    files = {p.relative_to(root).as_posix(): base64.b64encode(p.read_bytes()).decode() for p in root.rglob('*') if p.is_file()}
    next_world = st.load()
    next_world['auto']['cfg']['liuzhong_turns'] = 5
    with contextlib.redirect_stdout(io.StringIO()):
        result = module.op_commit_no_advance({'world': next_world, 'logLine': '- R0 合成审阅｜配置变更', 'files': files})
    assert result['code'] == 0, result
    returned = result['files']
    added = sorted(p for p in returned if p.startswith('backups/') and p not in files)
    assert any(p.endswith('.json') for p in added)
    assert not any(p.endswith('.npz') for p in added)
    print(json.dumps({'case': 'A_org_commit_no_advance', 'code': result['code'], 'same_turn': result['world']['turn'] == next_world['turn'], 'new_json_backups': sum(p.endswith('.json') for p in added), 'new_npz_backups': sum(p.endswith('.npz') for p in added)}, ensure_ascii=False))
