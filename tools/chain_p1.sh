#!/bin/bash
cd /workspace/xchao-sim-dev
while pgrep -f "pi_run.py P1 init-households" >/dev/null; do sleep 5; done
for t in production taxes consume; do
  python3 tools/pi_run.py P1 $t deepseek deepseek-flash pi_tasks/p1_${t}_full.md 1200
done
echo CHAIN_DONE
