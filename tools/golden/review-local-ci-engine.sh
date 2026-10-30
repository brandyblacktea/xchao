#!/usr/bin/env bash
# 审阅方本地复现 CI「引擎对拍」与「模块套件」两个 job（按 ci.yml 原文）。只读诊断用，不进 CI。
# 用法：bash tools/golden/review-local-ci-engine.sh <候选代码的工作树路径>
# 约束：tools/regress.py 断言工作树目录名为 xchao-sim-dev（与 CI 同名）。请用
#   git worktree add <某处>/xchao-sim-dev <候选SHA> 检出后再跑；不要在线上目录跑。
# 云端 runner 因账户限额不启动时，以本脚本 + review-local-ci-app.sh 的结果作为合并闸门（产品方 2026-10-30 确认）。
# ci.yml 变了，这里要同步改：两边不一致时以 ci.yml 为准。
set -eo pipefail
cd "$1"
W=$(mktemp -d)
python3 sim.py --world $W/w.json init --force >/dev/null
python3 sim.py --world $W/w.json status >/dev/null
python3 sim.py --world $W/w.json act --type 拨款 --target E04 --amount 30 --actor 秦惊鸿 --note "试" >/dev/null
echo "STEP 引擎自检 OK"
python3 tools/regress.py --turns 120 --mode legacy | tee $W/legacy.txt | tail -3; grep -q IDENTICAL $W/legacy.txt; echo "STEP 对拍legacy OK"
python3 tools/regress.py --turns 120 --mode bal | tee $W/bal.txt | tail -3; grep -q IDENTICAL $W/bal.txt; echo "STEP 对拍bal OK"
python3 tools/o1_checks.py | tail -2; python3 tools/p4_checks.py | tail -2; echo "STEP o1/p4 OK"
python3 tools/golden/suite_runner.py | tail -5; echo "STEP 模块套件 OK"
npx vitest run --reporter=verbose tests/t03-fixtures-matrix.test.ts | tee $W/m.txt | tail -4; grep -q "\[T03-MATRIX-PASS\]" $W/m.txt; echo "STEP T03矩阵(CI新步骤) OK"
