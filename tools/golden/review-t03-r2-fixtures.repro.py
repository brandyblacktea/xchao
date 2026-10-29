"""PR24第二轮负例守门诊断；仅修改临时副本，不改固化manifest。"""

import argparse
import io
import json
from pathlib import Path
import shutil
import sys
import tempfile
import zipfile
import numpy as np

parser = argparse.ArgumentParser()
parser.add_argument('--fixture-code', required=True, help='PR24的tools/golden/t03-fixtures目录')
parser.add_argument('--fixtures', default='/tmp/xc-t03-fixtures-r2/fixtures')
args = parser.parse_args()
code = Path(args.fixture_code).resolve()
sys.path.insert(0, str(code))
from verify import verify_fixture

manifest = json.loads((code / 'manifest.json').read_text())
root = Path(args.fixtures)
with tempfile.TemporaryDirectory(prefix='xc-t03-r2-canary-') as temporary:
    work = Path(temporary)
    fid = 'neg_13_abm_resource_header_len'
    target = work / fid
    shutil.copytree(root / fid, target)
    file = target / 'abm_state.npz'
    with zipfile.ZipFile(file) as archive:
        entries = {entry.filename: archive.read(entry) for entry in archive.infolist()}
    buffer = io.BytesIO()
    np.save(buffer, np.array(0, dtype=np.int64), allow_pickle=False)
    entries['g_big_hdr.npy'] = buffer.getvalue()
    with zipfile.ZipFile(file, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        for key, value in entries.items():
            archive.writestr(key, value)
    raw = entries['g_big_hdr.npy']
    header_bytes = int.from_bytes(raw[8:10], 'little')
    assert header_bytes <= 4096
    errors, notes, payload, container = verify_fixture(fid, manifest['fixtures'][fid], str(target), False)
    print(json.dumps({'case': '超长Header缺陷被移除', 'headerBytes': header_bytes, 'errors': errors, 'payload': payload, 'container': container}, ensure_ascii=False))

    fid = 'neg_08_abm_corrupted_zip'
    target = work / fid
    shutil.copytree(root / fid, target)
    (target / 'abm_state.npz').write_bytes(b'unrelated different corrupted bytes')
    errors, notes, payload, container = verify_fixture(fid, manifest['fixtures'][fid], str(target), True)
    print(json.dumps({'case': '基准模式坏包字节完全替换', 'errors': errors, 'payload': payload, 'container': container}, ensure_ascii=False))

    # 正向保护：真实数值变化仍必须失败，避免诊断自身放宽数值检查。
    fid = 'pos_04_abm_v2_small_r0'
    target = work / fid
    shutil.copytree(root / fid, target)
    file = target / 'abm_state.npz'
    with np.load(file, allow_pickle=False) as archive:
        arrays = {key: archive[key] for key in archive.files}
    arrays['h_silver'][0] += 1
    np.savez_compressed(file, **arrays)
    errors, notes, payload, container = verify_fixture(fid, manifest['fixtures'][fid], str(target), False)
    print(json.dumps({'case': '数值变化保护仍生效', 'errorCount': len(errors), 'payload': payload, 'container': container}, ensure_ascii=False))
    assert errors and payload == 'DIVERGED'
