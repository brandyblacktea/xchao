"""PR24第三轮守门复验；只修改临时底本副本，任何未拦截的破坏使进程失败。"""

import argparse
import io
import json
from pathlib import Path
import shutil
import struct
import sys
import tempfile
import zipfile

import numpy as np


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--fixture-code', required=True)
    parser.add_argument('--fixtures', required=True)
    args = parser.parse_args()
    code = Path(args.fixture_code).resolve()
    sys.path.insert(0, str(code))
    from verify import verify_fixture

    manifest = json.loads((code / 'manifest.json').read_text())
    root = Path(args.fixtures).resolve()
    failures = []

    def check(case, fid, target, is_baseline, **details):
        errors, notes, payload, container = verify_fixture(
            fid, manifest['fixtures'][fid], str(target), is_baseline
        )
        rejected = bool(errors)
        print(json.dumps(dict(case=case, rejected=rejected, errors=errors,
                              payload=payload, container=container, **details),
                         ensure_ascii=False))
        if not rejected:
            failures.append(case)

    with tempfile.TemporaryDirectory(prefix='xc-t03-r3-canary-') as temporary:
        work = Path(temporary)
        fid = 'neg_13_abm_resource_header_len'
        for version in [(1, 0), (2, 0)]:
            target = work / f'header-{version[0]}'
            shutil.copytree(root / fid, target)
            file = target / 'abm_state.npz'
            with zipfile.ZipFile(file) as archive:
                entries = {entry.filename: archive.read(entry) for entry in archive.infolist()}
            buffer = io.BytesIO()
            np.lib.format.write_array(buffer, np.array(0, dtype=np.int64),
                                      version=version, allow_pickle=False)
            raw = buffer.getvalue()
            length_size = 2 if version[0] == 1 else 4
            header_bytes = int.from_bytes(raw[8:8 + length_size], 'little')
            assert header_bytes < 4096
            entries['g_big_hdr.npy'] = raw
            with zipfile.ZipFile(file, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
                for name, data in entries.items():
                    archive.writestr(name, data)
            details = dict(npyVersion=list(version), actualHeaderBytes=header_bytes)
            if version[0] == 2:
                details['incorrectOffsetValue'] = struct.unpack('<I', raw[10:14])[0]
            check('移除超长Header缺陷', fid, target, False, **details)

        fid = 'neg_08_abm_corrupted_zip'
        target = work / fid
        shutil.copytree(root / fid, target)
        (target / 'abm_state.npz').write_bytes(b'unrelated different corrupted bytes')
        for baseline in (True, False):
            check('坏包被无关字节替换', fid, target, baseline, baseline=baseline)

        fid = 'pos_04_abm_v2_small_r0'
        target = work / fid
        shutil.copytree(root / fid, target)
        file = target / 'abm_state.npz'
        with np.load(file, allow_pickle=False) as archive:
            arrays = {key: archive[key] for key in archive.files}
        arrays['h_silver'][0] += 1
        np.savez_compressed(file, **arrays)
        check('数值变化保护', fid, target, False)

    print(json.dumps({'unrejectedCases': failures}, ensure_ascii=False))
    return 1 if failures else 0


if __name__ == '__main__':
    sys.exit(main())
