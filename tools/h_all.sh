#!/bin/bash
# H 段全套回归（串行；regress/regress_a 共用目录，不可并跑）。不调模型（各检查用 /bin/false 或假 pi）。
# play_report_checks.py 须带 act 结果 json 作参数（旬报改版的离线检查），不在本套内
cd "$(dirname "$0")/.."; unset XCHAO_TEST_BASE
r(){ echo "=== $*"; timeout 1800 python3 "$@" 2>&1 | tail -3; echo "rc=${PIPESTATUS[0]}"; }
for m in legacy bal; do for s in 1 2 3; do r tools/regress_a.py --mode $m --seed $s; r tools/regress_a.py --mode $m --seed $s --auto-on; done; done
r tools/regress.py --mode legacy; r tools/regress.py --mode bal
for t in a1_checks a2_checks a3_checks a4_checks a6_checks a7_checks z0_checks z1_checks z3_checks zfix_checks o1_checks o2_checks p2_checks p3_checks p4_checks; do r tools/$t.py; done
r tools/a5_dryrun.py --days 30
for t in h1_checks e1_checks q1_checks s1_checks s2_checks x1_checks; do XCHAO_TEST_BASE=/workspace/xchao-sim-testbase/20261023-live-R1 r tools/$t.py; done
