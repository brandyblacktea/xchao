#!/usr/bin/env bash
# A 自动推进上线（须皇上单独批准后才跑；须 Z 已上线）：前提检查 → 快照 → 拷贝上核对 → 换代码与 GM说明 → 线上核对；任一步失败自动回滚。
# 只换代码：不开 auto、不写 world、不加日志、不推进回合、不建 routine。开自动推进另由皇上下旨：sim.py auto on --by "圣裁出处"。
set -u
LIVE=${LIVE:-/workspace/xchao-sim}; DEV=/workspace/xchao-sim-dev-a; ZDEV=${ZDEV:-/workspace/xchao-sim-dev}; TS=$(date +%Y%m%d-%H%M%S); SNAP=${ARCH:-/workspace/xchao-sim-archive}/$TS
FILES="sim.py play.py openedict.py opennorm.py socsim.py zonghui.py auto.py GM说明.md"
# 0 前提：Z 已上线（线上代码 = Z 版 112ea0d）
for f in sim.py play.py openedict.py opennorm.py socsim.py zonghui.py; do
  [ -f "$LIVE/$f" ] && (cd "$ZDEV" && git show 112ea0d:$f) | cmp -s - "$LIVE/$f" || { echo "✗ 线上 $f 不是 Z 版（112ea0d）：须先上线 Z（若 Z 上线时又有改动，先把 auto-advance 分支 rebase 上去再重核）"; exit 1; }
done
die(){ echo "✗ $*"; echo "回滚…"; bash "$SNAP/ROLLBACK.sh"; exit 1; }
mkdir -p "$SNAP" && cp -a "$LIVE"/. "$SNAP"/ || { echo "✗ 快照失败（线上未动）"; exit 1; }
(cd "$SNAP" && find . -type f ! -name SHA256SUMS ! -name ROLLBACK.sh ! -path './__pycache__/*' -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
(cd "$SNAP" && sha256sum -c --quiet SHA256SUMS) || { echo "✗ 快照校验失败（线上未动）"; exit 1; }
cat > "$SNAP/ROLLBACK.sh" <<RB
#!/usr/bin/env bash
# 回滚到 $TS 快照：删上线新增文件 auto.py（及若已开 auto 后生成的 inbox/huishang/ticks），按快照还原全部文件，再校验
cd $LIVE && rm -f auto.py .auto.lock ticks.jsonl && rm -rf __pycache__ inbox huishang
cp -a $SNAP/. $LIVE/ && rm -f $LIVE/SHA256SUMS $LIVE/ROLLBACK.sh $LIVE/before.sha256 $LIVE/after.sha256
cd $LIVE && sha256sum -c --quiet $SNAP/SHA256SUMS && echo "已回滚到 $TS"
RB
echo "快照：$SNAP（$(wc -l < "$SNAP/SHA256SUMS") 个文件）"
(cd "$LIVE" && sha256sum world.json log.md abm_state.npz) > "$SNAP/before.sha256"
python3 "$LIVE/sim.py" status > /tmp/a_status_before.txt 2>&1 || true
python3 "$LIVE/sim.py" month > /tmp/a_month_before.txt 2>&1 || true
# 1 拷贝上核对（旧命令与 Z 版逐字节同；ABM 开/关/关+open off）
python3 "$DEV/tools/deploy_verify_a.py" "$LIVE" "$DEV" || { echo "✗ 拷贝核对不同（线上未动）"; exit 1; }
# 2 换文件
for f in $FILES; do cp "$DEV/$f" "$LIVE/$f" || die "拷贝 $f 失败"; done
# 3 线上核对：存档三件逐字节不动；status/month 不变；无新备份；代码与 dev 同；旧命令不引入 zonghui/openedict/AI
(cd "$LIVE" && sha256sum world.json log.md abm_state.npz) > "$SNAP/after.sha256"
diff "$SNAP/before.sha256" "$SNAP/after.sha256" || die "存档变了"
python3 "$LIVE/sim.py" status > /tmp/a_status_after.txt 2>&1; diff /tmp/a_status_before.txt /tmp/a_status_after.txt || die "status 变了"
python3 "$LIVE/sim.py" month > /tmp/a_month_after.txt 2>&1; diff /tmp/a_month_before.txt /tmp/a_month_after.txt || die "month 变了"
diff <(ls "$SNAP/backups" | wc -l) <(ls "$LIVE/backups" | wc -l) || die "多出备份"
for f in $FILES; do cmp -s "$DEV/$f" "$LIVE/$f" || die "$f 与 dev 不同"; done
python3 - "$LIVE" <<'PY' || die "旧命令竟引入 auto/zonghui/openedict/AI"
import sys, subprocess
code = "import sys; sys.argv=['sim.py','status']; sys.path.insert(0,%r); import runpy, io, contextlib\nwith contextlib.redirect_stdout(io.StringIO()): runpy.run_path(%r, run_name='__main__')\nbad=[m for m in ('auto','zonghui','openedict','opennorm','play') if m in sys.modules]; print(bad); sys.exit(1 if bad else 0)" % (sys.argv[1], sys.argv[1] + "/sim.py")
sys.exit(subprocess.run([sys.executable, "-c", code], cwd=sys.argv[1]).returncode)
PY
[ ! -e "$LIVE/inbox" ] && [ ! -e "$LIVE/ticks.jsonl" ] || die "竟生出 inbox/ticks（auto 应仍关）"
echo "✓ A 上线完成 $TS（自动推进仍关；routine 未建）；回滚：bash $SNAP/ROLLBACK.sh"
