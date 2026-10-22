#!/usr/bin/env bash
# A 补丁上线（12:00/12:03/12:08 圣裁：每旬上奏闸、dispatch、19:00、bot 名册同步）：
# 前提检查（线上=已上线 A 版 d45dca2）→ 快照 → 拷贝上核对 → 换代码 → 线上核对 → auto set time 19:00 → 放 bots.json → roster sync → 核对；任一步失败自动回滚。
set -u
LIVE=${LIVE:-/workspace/xchao-sim}; DEV=/workspace/xchao-sim-dev-a; BASEC=${BASEC:-d45dca2}; TS=$(date +%Y%m%d-%H%M%S); SNAP=${ARCH:-/workspace/xchao-sim-archive}/$TS
CODE="sim.py play.py openedict.py opennorm.py socsim.py zonghui.py auto.py"; FILES="$CODE GM说明.md"
BY_T="圣裁 2026-10-22 12:08：每日推进改 19:00"; BY_S="圣裁 2026-10-22 12:00：bot 回传名册"
for f in $FILES; do
  [ -f "$LIVE/$f" ] && (cd "$DEV" && git show $BASEC:$f) | cmp -s - "$LIVE/$f" || { echo "✗ 线上 $f 不是已上线的 A 版（$BASEC）"; exit 1; }
done
die(){ echo "✗ $*"; echo "回滚…"; bash "$SNAP/ROLLBACK.sh"; exit 1; }
mkdir -p "$SNAP" && cp -a "$LIVE"/. "$SNAP"/ || { echo "✗ 快照失败（线上未动）"; exit 1; }
rm -rf "$SNAP/__pycache__"
(cd "$SNAP" && find . -type f ! -name SHA256SUMS ! -name ROLLBACK.sh -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
(cd "$SNAP" && sha256sum -c --quiet SHA256SUMS) || { echo "✗ 快照校验失败（线上未动）"; exit 1; }
cat > "$SNAP/ROLLBACK.sh" <<RB
#!/usr/bin/env bash
# 回滚到 $TS 快照：删上线后新生文件（bots.json、inbox、huishang、ticks、锁），按快照还原全部文件，再校验
cd $LIVE && rm -rf __pycache__ inbox huishang && rm -f bots.json ticks.jsonl .auto.lock
cp -a $SNAP/. $LIVE/ && rm -f $LIVE/SHA256SUMS $LIVE/ROLLBACK.sh $LIVE/before.sha256 $LIVE/after.sha256 $LIVE/status_*.txt $LIVE/month_*.txt
cd $LIVE && sha256sum -c --quiet $SNAP/SHA256SUMS && echo "已回滚到 $TS"
RB
echo "快照：$SNAP（$(wc -l < "$SNAP/SHA256SUMS") 个文件）"
(cd "$LIVE" && sha256sum world.json log.md abm_state.npz) > "$SNAP/before.sha256"
python3 "$LIVE/sim.py" status > "$SNAP/status_0.txt" 2>&1; python3 "$LIVE/sim.py" month > "$SNAP/month_0.txt" 2>&1
# 1 拷贝上核对（旧命令与线上现码逐字节同；ABM 开/关/关+open off）
python3 "$DEV/tools/deploy_verify_s.py" "$LIVE" "$DEV" || { echo "✗ 拷贝核对不同（线上未动）"; exit 1; }
# 2 换代码
for f in $FILES; do cp "$DEV/$f" "$LIVE/$f" || die "拷贝 $f 失败"; done
# 3 线上核对：存档三件不动；status/month 不变；无新备份；代码与 dev 同
(cd "$LIVE" && sha256sum world.json log.md abm_state.npz) > "$SNAP/after.sha256"
diff "$SNAP/before.sha256" "$SNAP/after.sha256" || die "存档变了"
python3 "$LIVE/sim.py" status > "$SNAP/status_1.txt" 2>&1; diff "$SNAP/status_0.txt" "$SNAP/status_1.txt" || die "status 变了"
python3 "$LIVE/sim.py" month > "$SNAP/month_1.txt" 2>&1; diff "$SNAP/month_0.txt" "$SNAP/month_1.txt" || die "month 变了"
diff <(ls "$SNAP/backups" | wc -l) <(ls "$LIVE/backups" | wc -l) || die "多出备份"
for f in $FILES; do cmp -s "$DEV/$f" "$LIVE/$f" || die "$f 与 dev 不同"; done
# 4 推进时刻 19:00（参数）
cd "$LIVE" && python3 sim.py auto set time 19:00 --by "$BY_T" > "$SNAP/set_time.out" 2>&1 || die "auto set time 失败：$(cat $SNAP/set_time.out)"
# 5 bots.json + roster sync
cp "$DEV/tools/bots_live.json" "$LIVE/bots.json" || die "放 bots.json 失败"
cp "$LIVE/world.json" "$SNAP/world_presync.json"; python3 sim.py status > "$SNAP/status_2.txt" 2>&1
python3 sim.py roster sync --by "$BY_S" > "$SNAP/sync.out" 2>&1 || die "roster sync 失败：$(tail -3 $SNAP/sync.out)"
# 6 核对：不推进；world 只动 roster/roster_hist/loy/auto；status 只多名册相关行；month 不变
python3 - "$SNAP/world_presync.json" "$LIVE/world.json" <<'PY' || die "sync 动了名册以外的东西"
import json, sys
a = json.load(open(sys.argv[1], encoding="utf-8")); b = json.load(open(sys.argv[2], encoding="utf-8"))
ch = {k for k in set(a) | set(b) if a.get(k) != b.get(k)}
assert a["turn"] == b["turn"] == 0, "回合变了"
assert ch <= {"roster", "roster_hist", "loy", "auto"}, ch
assert all(a["loy"][k] == b["loy"][k] for k in a["loy"]), "旧人忠好变了"
ak = {k for k in set(a["auto"]) | set(b["auto"]) if a["auto"].get(k) != b["auto"].get(k)}
assert ak <= {"renshi", "defer"}, ak
print("sync 只动：", sorted(ch), "auto 内：", sorted(ak))
PY
python3 sim.py status > "$SNAP/status_3.txt" 2>&1; python3 sim.py month > "$SNAP/month_3.txt" 2>&1
diff "$SNAP/month_0.txt" "$SNAP/month_3.txt" || die "sync 后 month 变了"
diff "$SNAP/status_2.txt" "$SNAP/status_3.txt" | grep '^[<>]' | grep -v -E '^[<>] (忠/好：|名册：)' && die "sync 后 status 有名册以外的行变了"
echo "status 变动行（只限名册相关）："; diff "$SNAP/status_2.txt" "$SNAP/status_3.txt" | grep '^[<>]'
echo "✓ A 补丁上线完成 $TS；回滚：bash $SNAP/ROLLBACK.sh"
