#!/usr/bin/env bash
# Z 名册+总会入引擎上线（须皇上单独批准后才跑）：快照 → 拷贝上核对 → 换代码与 GM说明 → 线上核对；任一步失败自动回滚。
# 只换代码：不开名册、不开总会、不写 world、不加日志、不推进回合。开总会另由皇上下旨：sim.py zh on --by "圣裁出处"。
set -u
LIVE=${LIVE:-/workspace/xchao-sim}; DEV=/workspace/xchao-sim-dev; TS=$(date +%Y%m%d-%H%M%S); SNAP=${ARCH:-/workspace/xchao-sim-archive}/$TS
FILES="sim.py play.py openedict.py opennorm.py socsim.py zonghui.py GM说明.md"
die(){ echo "✗ $*"; echo "回滚…"; bash "$SNAP/ROLLBACK.sh"; exit 1; }
mkdir -p "$SNAP" && cp -a "$LIVE"/. "$SNAP"/ || { echo "✗ 快照失败（线上未动）"; exit 1; }
(cd "$SNAP" && find . -type f ! -name SHA256SUMS ! -name ROLLBACK.sh ! -path './__pycache__/*' -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
(cd "$SNAP" && sha256sum -c --quiet SHA256SUMS) || { echo "✗ 快照校验失败（线上未动）"; exit 1; }
cat > "$SNAP/ROLLBACK.sh" <<RB
#!/usr/bin/env bash
# 回滚到 $TS 快照：删上线新增文件 zonghui.py，按快照还原全部文件，再校验
cd $LIVE && rm -f zonghui.py && rm -rf __pycache__
cp -a $SNAP/. $LIVE/ && rm -f $LIVE/SHA256SUMS $LIVE/ROLLBACK.sh $LIVE/before.sha256 $LIVE/after.sha256
cd $LIVE && sha256sum -c --quiet $SNAP/SHA256SUMS && echo "已回滚到 $TS"
RB
echo "快照：$SNAP（$(wc -l < "$SNAP/SHA256SUMS") 个文件）"
(cd "$LIVE" && sha256sum world.json log.md abm_state.npz) > "$SNAP/before.sha256"
python3 "$LIVE/sim.py" status > /tmp/z_status_before.txt 2>&1 || true
python3 "$LIVE/sim.py" month > /tmp/z_month_before.txt 2>&1 || true
# 1 拷贝上核对（旧命令逐字节同；ABM 开/关/关+open off）
python3 "$DEV/tools/deploy_verify_z.py" "$LIVE" "$DEV" || { echo "✗ 拷贝核对不同（线上未动）"; exit 1; }
# 2 换文件
for f in $FILES; do cp "$DEV/$f" "$LIVE/$f" || die "拷贝 $f 失败"; done
# 3 线上核对：存档三件逐字节不动；status/month 不变；无新备份；代码与 dev 同；旧命令不引入 zonghui/openedict/AI
(cd "$LIVE" && sha256sum world.json log.md abm_state.npz) > "$SNAP/after.sha256"
diff "$SNAP/before.sha256" "$SNAP/after.sha256" || die "存档变了"
python3 "$LIVE/sim.py" status > /tmp/z_status_after.txt 2>&1; diff /tmp/z_status_before.txt /tmp/z_status_after.txt || die "status 变了"
python3 "$LIVE/sim.py" month > /tmp/z_month_after.txt 2>&1; diff /tmp/z_month_before.txt /tmp/z_month_after.txt || die "month 变了"
diff <(ls "$SNAP/backups" | wc -l) <(ls "$LIVE/backups" | wc -l) || die "多出备份"
for f in $FILES; do cmp -s "$DEV/$f" "$LIVE/$f" || die "$f 与 dev 不同"; done
python3 - "$LIVE" <<'PY' || die "旧命令竟引入 zonghui/openedict/AI"
import sys, subprocess
code = "import sys; sys.argv=['sim.py','status']; sys.path.insert(0,%r); import runpy, io, contextlib\nwith contextlib.redirect_stdout(io.StringIO()): runpy.run_path(%r, run_name='__main__')\nbad=[m for m in ('zonghui','openedict','opennorm','play') if m in sys.modules]; print(bad); sys.exit(1 if bad else 0)" % (sys.argv[1], sys.argv[1] + "/sim.py")
sys.exit(subprocess.run([sys.executable, "-c", code], cwd=sys.argv[1]).returncode)
PY
echo "✓ Z 上线完成 $TS（名册/总会仍关）；回滚：bash $SNAP/ROLLBACK.sh"
