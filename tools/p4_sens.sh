#!/bin/bash
# P4 敏感性：每个参数 ×低/高 各跑 10 年（无事件、平衡开、从 live 副本），汇总末年
cd "$(dirname "$0")/.." ; W=${W:-/tmp/p4f/live_copy.json}; OUT=${OUT:-/tmp/p4s}; mkdir -p $OUT
run(){ timeout 770 python3 tools/abm_longrun.py --world $W --no-events --bal "$@" ; }
declare -a C=(
"side_lo|--set side_income=0.85" "side_hi|--set side_income=1.15"
"rentxd_lo|--set rent_rate=[0.5,0.5,0.35]" "rentxd_hi|--set rent_rate=[0.5,0.5,0.45]"
"crisis_lo|--set crisis_famine=0.25" "crisis_hi|--set crisis_famine=0.75"
"relax_lo|--set anger_relax=0.02" "relax_hi|--set anger_relax=0.04"
"revp_lo|--set rev_p=0.1" "revp_hi|--set rev_p=0.3"
"levyA_lo|--set levy_anger=0.5 --pol 加派:北直隶=0.3,加派:浙江=0.3,加派:宣大=0.3" "levyA_hi|--set levy_anger=1.5 --pol 加派:北直隶=0.3,加派:浙江=0.3,加派:宣大=0.3")
i=0; for c in "${C[@]}"; do n=${c%%|*}; a=${c#*|}; run $a > $OUT/$n.txt 2>&1 & i=$((i+1)); if [ $((i % 6)) -eq 0 ]; then wait; fi; done; wait
for f in $OUT/*.txt; do echo "$(basename $f .txt) $(grep -E '^10\.0 ' $f | cut -c1-200)"; done
