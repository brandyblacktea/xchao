#!/usr/bin/env bash
# 审阅方本地复现 CI「应用」job，以及引擎 job 中依赖 node 的两步（文本层差分、金标）。只读诊断用，不进 CI。
# 用法：bash tools/golden/review-local-ci-app.sh <候选代码的工作树路径>
# 未包含「真 Postgres 并发检查」：需要本机 PostgreSQL，按 ci.yml 该步骤原文单独跑
#   （建库 xchao_ci、npm run db:migrate、npx tsx scripts/check-postgres-concurrency.ts，须 7/7 通过）。
set -eo pipefail
cd "$1"
W=$(mktemp -d)
# 清掉上一个候选留下的 .next：其中生成的路由类型会让 typecheck 误报找不到别的分支的路由
rm -rf .next
npm ci --no-audit --no-fund >/dev/null 2>&1; echo "STEP npm ci OK"
npm run typecheck >/dev/null; echo "STEP typecheck OK"
npm test 2>&1 | tail -8; echo "STEP npm test OK"
npx tsx scripts/check-secrets.ts --no-history | tee $W/sec.txt | tail -2; grep -q 干净 $W/sec.txt; echo "STEP 凭证 OK"
python3 tools/golden/text_diff.py | tee $W/td.txt | tail -2; grep -q 全部一致 $W/td.txt; echo "STEP 文本层差分 OK"
python3 tools/golden/gen.py --gen --check --seeds 1-20 --turns 120 | tee $W/g.txt | tail -2; grep -q "全部 IDENTICAL" $W/g.txt; echo "STEP 金标 OK"
PGLITE_DIR=.pglite npm run db:local >/dev/null 2>&1; PGLITE_DIR=.pglite npx tsx scripts/acceptance-w1.ts | tail -3; echo "STEP W1 OK"
export PGLITE_DIR=.pglite-w3 APP_SECRET=build-time-placeholder
npm run db:local --silent >/dev/null 2>&1; npx tsx scripts/acceptance-w3.ts | tee $W/w3.txt | tail -3
grep -qE "^PASS " $W/w3.txt; ! grep -qE "^FAIL " $W/w3.txt; grep -qE "^[0-9]+/[0-9]+ 通过$" $W/w3.txt; echo "STEP W3 OK (SKIP $(grep -cE '^SKIP ' $W/w3.txt))"
APP_SECRET=build-time-placeholder npm run build >/dev/null 2>&1; echo "STEP build OK"
