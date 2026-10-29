"""PR22统计独立诊断：使用临时PGlite和脚本副本验证真实CLI计数与失败退出。"""

import os
from pathlib import Path
import re
import subprocess
import tempfile

root = Path(__file__).resolve().parents[2]
runner = str(root / 'node_modules/.bin/tsx')
env = dict(os.environ, DATABASE_URL='', ENGINE_BASE_URL='', APP_SECRET='review-w3-synthetic-only-not-a-real-key')

with tempfile.TemporaryDirectory(prefix='xc-w3-cli-') as temporary:
    env['PGLITE_DIR'] = temporary + '/db'
    init = subprocess.run([runner, 'scripts/db-local.ts'], cwd=root, env=env, capture_output=True, text=True)
    assert init.returncode == 0, init.stderr
    success = subprocess.run([runner, 'scripts/acceptance-w3.ts'], cwd=root, env=env, capture_output=True, text=True)
    Path('/tmp/xc-w3-cli-success.log').write_text(success.stdout + success.stderr)
    counts = {status: len(re.findall('^' + status + ' ', success.stdout, re.M)) for status in ['PASS', 'FAIL', 'SKIP']}
    assert counts == {'PASS': 23, 'FAIL': 0, 'SKIP': 3}, counts
    assert success.returncode == 0
    assert '\n23/26 通过\n' in success.stdout
    assert '明细：23 PASS / 0 FAIL / 3 SKIP' in success.stdout
    print('真实无模型CLI：', counts, 'exit', success.returncode, flush=True)

    # 仅在一次性脚本副本注入一条假断言失败，不修改正式脚本或降低断言。
    source = (root / 'scripts/acceptance-w3.ts').read_text()
    needle = 'function check(name: string, ok: boolean, detail = ""): void {'
    assert source.count(needle) == 1
    fixture = root / 'scripts/.review-negative-acceptance-w3.ts'
    assert not fixture.exists()
    try:
        fixture.write_text(source.replace(needle, needle + '\n  if (name.includes("国势如何")) ok = false;'))
        failure = subprocess.run([runner, str(fixture)], cwd=root, env=env, capture_output=True, text=True)
        Path('/tmp/xc-w3-cli-failure.log').write_text(failure.stdout + failure.stderr)
        counts = {status: len(re.findall('^' + status + ' ', failure.stdout, re.M)) for status in ['PASS', 'FAIL', 'SKIP']}
        assert counts == {'PASS': 22, 'FAIL': 1, 'SKIP': 3}, counts
        assert failure.returncode == 1, failure.returncode
        assert '明细：22 PASS / 1 FAIL / 3 SKIP' in failure.stdout
        print('副本故障注入CLI：', counts, 'exit', failure.returncode, flush=True)
    finally:
        fixture.unlink(missing_ok=True)
