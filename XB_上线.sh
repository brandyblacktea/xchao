#!/usr/bin/env bash
# 募乡兵上线（2026-10-25 08:43 圣裁「准上线招募乡兵」；E12 不改、不手改存档、train_xun 保持 6）
# 前提（线上代码/文档=e806991，无 xiangbing.py）→ 持推进锁 → 快照(+ROLLBACK.sh+校验) → 拷贝上演练回滚 → 拷贝上核对旧命令 → 换 6 文件
# → 核对（world/log/ticks/npz/backups/status/month 不动）→ 放锁。不 act、不 tick、不 xiang set、不发消息；任一步失败自动回滚。
set -u
LIVE=${LIVE:-/workspace/xchao-sim}; DEV=${DEV:-/workspace/xchao-sim-dev}; BASEC=${BASEC:-e806991}; TS=$(date +%Y%m%d-%H%M%S); SNAP=${ARCH:-/workspace/xchao-sim-archive}/$TS-pre-xiang; OUT=$SNAP-run
FILES="sim.py play.py shangci.py xiangbing.py rules.md GM说明.md"
for f in sim.py play.py shangci.py rules.md GM说明.md auto.py qi.py socsim.py zonghui.py openedict.py opennorm.py; do
  (cd "$DEV" && git show $BASEC:$f) | cmp -s - "$LIVE/$f" || { echo "✗ 线上 $f 不是 $BASEC，停"; exit 1; }
done
[ -e "$LIVE/xiangbing.py" ] && { echo "✗ 线上已有 xiangbing.py，停"; exit 1; }
exec 9>>"$LIVE/.auto.lock"; flock -w 300 9 || { echo "✗ 推进锁 300 秒未得（正在 tick？），停（线上未动）"; exit 1; }
echo "已持推进锁 $(date '+%F %T')"
die(){ echo "✗ $*"; echo "回滚…"; bash "$SNAP/ROLLBACK.sh"; flock -u 9; exit 1; }
mkdir -p "$SNAP" "$OUT" && cp -a "$LIVE"/. "$SNAP"/ || { echo "✗ 快照失败（线上未动）"; exit 1; }
rm -rf "$SNAP/__pycache__"
(cd "$SNAP" && find . -type f ! -name SHA256SUMS ! -name ROLLBACK.sh -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
(cd "$SNAP" && sha256sum -c --quiet SHA256SUMS) || { echo "✗ 快照校验失败（线上未动）"; exit 1; }
cat > "$SNAP/ROLLBACK.sh" <<RB
#!/usr/bin/env bash
# 回滚到 $TS 快照（募乡兵上线前）：删快照里没有的文件（xiangbing.py、新备份等），按快照还原全部文件，再校验。可 LIVE=别处 演练。
LIVE=\${LIVE:-$LIVE}; S=$SNAP
cd "\$LIVE" && rm -rf __pycache__
python3 - "\$LIVE" "\$S" <<'PY'
import os, sys
L, S = sys.argv[1], sys.argv[2]
for r, ds, fs in os.walk(L):
    for f in fs:
        p = os.path.join(r, f); rel = os.path.relpath(p, L)
        if not os.path.exists(os.path.join(S, rel)): os.remove(p); print("删", rel)
PY
cp -a "\$S"/. "\$LIVE"/ && rm -f "\$LIVE/SHA256SUMS" "\$LIVE/ROLLBACK.sh"
cd "\$LIVE" && sha256sum -c --quiet "\$S/SHA256SUMS" && echo "已回滚到 $TS"
RB
echo "快照：$SNAP（$(wc -l < "$SNAP/SHA256SUMS") 个文件）"
# 演练回滚：拷贝 → 装新码并加一份假备份 → ROLLBACK（LIVE=拷贝）→ 校验
R=$(mktemp -d /tmp/xb-rb-XXXX); cp -a "$LIVE"/. "$R"/; for f in $FILES; do cp "$DEV/$f" "$R/$f"; done; echo x > "$R/backups/zz_rehearsal"
LIVE="$R" bash "$SNAP/ROLLBACK.sh" > "$OUT/rollback_rehearsal.txt" 2>&1 && [ ! -e "$R/xiangbing.py" ] && [ ! -e "$R/backups/zz_rehearsal" ] \
  || { cat "$OUT/rollback_rehearsal.txt"; flock -u 9; echo "✗ 回滚演练失败（线上未动）"; exit 1; }
rm -rf "$R"; echo "回滚演练：$(tail -1 "$OUT/rollback_rehearsal.txt")"
(cd "$LIVE" && sha256sum world.json log.md abm_state.npz ticks.jsonl) > "$OUT/before.sha256"
cd "$LIVE"
python3 sim.py status > "$OUT/status_0.txt" 2>&1; python3 sim.py month > "$OUT/month_0.txt" 2>&1
python3 "$DEV/tools/deploy_verify_xiang.py" "$LIVE" "$DEV" > "$OUT/verify.out" 2>&1 || { cat "$OUT/verify.out"; flock -u 9; echo "✗ 拷贝核对不同（线上未动）"; exit 1; }
cat "$OUT/verify.out"
for f in $FILES; do cp "$DEV/$f" "$LIVE/$f" || die "拷贝 $f 失败"; done
(cd "$LIVE" && sha256sum world.json log.md abm_state.npz ticks.jsonl) > "$OUT/after.sha256"
diff "$OUT/before.sha256" "$OUT/after.sha256" || die "存档变了"
python3 sim.py status > "$OUT/status_1.txt" 2>&1; diff "$OUT/status_0.txt" "$OUT/status_1.txt" || die "status 变了"
python3 sim.py month > "$OUT/month_1.txt" 2>&1; diff "$OUT/month_0.txt" "$OUT/month_1.txt" || die "month 变了"
diff <(ls "$SNAP/backups" | wc -l) <(ls "$LIVE/backups" | wc -l) || die "多出备份"
for f in $FILES; do cmp -s "$DEV/$f" "$LIVE/$f" || die "$f 与 dev 不同"; done
python3 sim.py xiang show > "$OUT/xiang_show.txt" 2>&1 || die "xiang show 失败"
(cd "$LIVE" && sha256sum world.json log.md abm_state.npz ticks.jsonl) > "$OUT/after2.sha256"
diff "$OUT/before.sha256" "$OUT/after2.sha256" || die "xiang show 动了存档"
python3 -c "import json;w=json.load(open('world.json'));assert 'xiang' not in w;print('R%d %s 太仓%s 无 xiang 键' % (w['turn'], w['date'], w['tc']))" || die "存档有 xiang"
flock -u 9; echo "已放推进锁 $(date '+%F %T')"
echo "✓ 募乡兵上线完成 $TS；记录 $OUT；回滚：bash $SNAP/ROLLBACK.sh"
