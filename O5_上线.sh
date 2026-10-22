#!/usr/bin/env bash
# O5 开放旨意上线：快照 → 拷贝上核对 → 换代码与 GM说明 → open on（只记一行日志）→ 线上核对；任一步失败自动回滚。
set -u
LIVE=${LIVE:-/workspace/xchao-sim}; DEV=/workspace/xchao-sim-dev; TS=$(date +%Y%m%d-%H%M%S); SNAP=${ARCH:-/workspace/xchao-sim-archive}/$TS
FILES="sim.py play.py openedict.py opennorm.py GM说明.md"
die(){ echo "✗ $*"; echo "回滚…"; bash "$SNAP/ROLLBACK.sh"; exit 1; }
mkdir -p "$SNAP" && cp -a "$LIVE"/. "$SNAP"/ || { echo "✗ 快照失败（线上未动）"; exit 1; }
(cd "$SNAP" && find . -type f ! -name SHA256SUMS ! -name ROLLBACK.sh ! -path './__pycache__/*' -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
(cd "$SNAP" && sha256sum -c --quiet SHA256SUMS) || { echo "✗ 快照校验失败（线上未动）"; exit 1; }
cat > "$SNAP/ROLLBACK.sh" <<RB
#!/usr/bin/env bash
# 回滚到 $TS 快照：删上线新增文件，按快照还原全部文件，再校验
cd $LIVE && rm -f openedict.py opennorm.py open_cache.json && rm -rf __pycache__
cp -a $SNAP/. $LIVE/ && rm -f $LIVE/SHA256SUMS $LIVE/ROLLBACK.sh $LIVE/before.sha256 $LIVE/after.sha256
cd $LIVE && sha256sum -c --quiet $SNAP/SHA256SUMS && echo "已回滚到 $TS"
RB
echo "快照：$SNAP（$(wc -l < "$SNAP/SHA256SUMS") 个文件）"
(cd "$LIVE" && sha256sum world.json log.md abm_state.npz $FILES 2>/dev/null) > "$SNAP/before.sha256"
python3 "$LIVE/sim.py" status > /tmp/o5_status_before.txt 2>&1 || true
cp "$LIVE/log.md" /tmp/o5_log_before.md
# 1 拷贝上核对（旧命令逐字节同；ABM 开/关/关+open off）
python3 "$DEV/tools/deploy_verify.py" "$LIVE" "$DEV" || { echo "✗ 拷贝核对不同（线上未动）"; exit 1; }
# 2 换文件
for f in $FILES; do cp "$DEV/$f" "$LIVE/$f" || die "拷贝 $f 失败"; done
# 3 开关：默认已开 → 只追加一行日志，不写 world
(cd "$LIVE" && python3 sim.py open on) || die "open on 失败"
# 4 线上核对
(cd "$LIVE" && sha256sum world.json log.md abm_state.npz $FILES) > "$SNAP/after.sha256"
for f in world.json abm_state.npz; do
  [ "$(grep " $f\$" "$SNAP/before.sha256")" = "$(grep " $f\$" "$SNAP/after.sha256")" ] || die "$f 变了"; done
[ "$(head -c "$(stat -c %s /tmp/o5_log_before.md)" "$LIVE/log.md" | sha256sum)" = "$(sha256sum < /tmp/o5_log_before.md)" ] || die "log.md 旧内容变了"
[ "$(($(wc -l < "$LIVE/log.md") - $(wc -l < /tmp/o5_log_before.md)))" = 1 ] || die "log.md 不是只多一行"
tail -1 "$LIVE/log.md" | grep -q "开放旨意开启（默认开，存档未改）" || die "日志行不对"
python3 "$LIVE/sim.py" status > /tmp/o5_status_after.txt 2>&1
diff /tmp/o5_status_before.txt /tmp/o5_status_after.txt || die "status 变了"
(cd "$LIVE" && ls backups | wc -l) > /tmp/o5_bk_after; diff <(ls "$SNAP/backups" | wc -l) /tmp/o5_bk_after || die "多出备份"
for f in sim.py play.py openedict.py opennorm.py; do cmp -s "$DEV/$f" "$LIVE/$f" || die "$f 与 dev 不同"; done
python3 - "$LIVE" <<'PY' || die "旧命令竟引入 openedict/AI"
import sys, subprocess
code = "import sys; sys.argv=['sim.py','status']; sys.path.insert(0,%r); import runpy, io, contextlib\nwith contextlib.redirect_stdout(io.StringIO()): runpy.run_path(%r, run_name='__main__')\nbad=[m for m in ('openedict','opennorm','play','numpy') if m in sys.modules]; print(bad); sys.exit(1 if bad and bad!=['numpy'] else 0)" % (sys.argv[1], sys.argv[1] + "/sim.py")
sys.exit(subprocess.run([sys.executable, "-c", code], cwd=sys.argv[1]).returncode)
PY
echo "✓ 上线完成 $TS；回滚：bash $SNAP/ROLLBACK.sh"
