"""从隔离T03底本派生首轮审阅负例；不读取生产档，不执行归档代码。"""

import argparse
from pathlib import Path
import zipfile
import numpy as np

parser = argparse.ArgumentParser()
parser.add_argument('--fixtures', default='/tmp/xc-t03-review-fixtures/fixtures')
parser.add_argument('--out', default='/tmp/xc-t03-review-extra')
args = parser.parse_args()
root = Path(args.out)
root.mkdir(parents=True, exist_ok=True)
source = Path(args.fixtures) / 'pos_04_abm_v2_small_r0/abm_state.npz'
with np.load(source, allow_pickle=False) as archive:
    arrays = {key: archive[key] for key in archive.files}

for name, mutate in [
    ('bad_c_dtype', lambda a: a.__setitem__('c_yield', a['c_yield'].astype(np.int8))),
    ('bad_g_shape', lambda a: a.__setitem__('g_due_hist', a['g_due_hist'].reshape(-1))),
    ('empty_v2_stats', lambda a: a.__setitem__('g_stats', np.empty((0,), dtype=np.float64))),
]:
    current = {key: value.copy() for key, value in arrays.items()}
    mutate(current)
    np.savez_compressed(root / (name + '.npz'), **current)

target = root / 'bad_crc.npz'
with zipfile.ZipFile(source) as archive:
    with zipfile.ZipFile(target, 'w', compression=zipfile.ZIP_STORED) as out:
        for entry in archive.infolist():
            out.writestr(entry.filename, archive.read(entry))
data = bytearray(target.read_bytes())
with zipfile.ZipFile(target) as archive:
    entry = archive.getinfo('h_debt.npy')
    offset = entry.header_offset
    start = offset + 30 + int.from_bytes(data[offset + 26:offset + 28], 'little') + int.from_bytes(data[offset + 28:offset + 30], 'little')
    data[start + entry.file_size - 1] ^= 1
target.write_bytes(data)
try:
    with zipfile.ZipFile(target) as archive:
        archive.read('h_debt.npy')
except zipfile.BadZipFile:
    print('独立ZIP库确认：bad_crc的实际CRC校验失败')
else:
    raise AssertionError('未构造出CRC失效负例')

raw = b"{'descr': '<i8', 'fortran_order': False, 'shape': (), 'descr': '|O8'}\n"
header = b'\x93NUMPY' + bytes([1, 0]) + len(raw).to_bytes(2, 'little') + raw + bytes(8)
with zipfile.ZipFile(root / 'duplicate_header_field.npz', 'w') as archive:
    archive.writestr('g_turn.npy', header)
print('已生成5份附加负例；仅写入显式诊断输出目录：', root)
