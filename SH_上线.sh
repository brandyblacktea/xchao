#!/usr/bin/env bash
# 赏赐上线（2026-10-24 20:24 圣裁「照首辅所拟：上线；加参数让赏赐只记账、不推进旬；内帑赏赐不扣内廷值」）
# 前提（线上代码=285c6e0，rules.md=上线前版，无 shangci.py）→ 持推进锁 → 快照(+ROLLBACK.sh) → 拷贝上核对 → 换代码 → 核对（存档/status/month/ticks 不动）
# → 放锁 → shang set advance 0、nt_neiwan 0（不推进）→ 核对。不 act、不 tick、不发消息；任一步失败自动回滚。
set -u
LIVE=${LIVE:-/workspace/xchao-sim}; DEV=${DEV:-/workspace/xchao-sim-dev}; BASEC=${BASEC:-285c6e0}; TS=$(date +%Y%m%d-%H%M%S); SNAP=${ARCH:-/workspace/xchao-sim-archive}/$TS-pre-shang; OUT=$SNAP-run
RULES_SHA=${RULES_SHA:-}; FILES="sim.py play.py shangci.py rules.md GM说明.md"
BY_ADV="圣裁 2026-10-24 20:24：赏赐只记账不推进旬"; BY_NT="圣裁 2026-10-24 20:24：内帑赏赐不扣内廷值"
for f in sim.py play.py GM说明.md auto.py qi.py socsim.py zonghui.py openedict.py opennorm.py; do
  (cd "$DEV" && git show $BASEC:$f) | cmp -s - "$LIVE/$f" || { echo "✗ 线上 $f 不是 $BASEC，停"; exit 1; }
done
[ -n "$RULES_SHA" ] && { echo "$RULES_SHA  $LIVE/rules.md" | sha256sum -c --quiet || { echo "✗ 线上 rules.md 已变，停"; exit 1; }; }
[ -e "$LIVE/shangci.py" ] && { echo "✗ 线上已有 shangci.py，停"; exit 1; }
exec 9>>"$LIVE/.auto.lock"; flock -w 300 9 || { echo "✗ 推进锁 300 秒未得（正在 tick？），停（线上未动）"; exit 1; }
echo "已持推进锁"
die(){ echo "✗ $*"; flock -u 9; echo "回滚…"; bash "$SNAP/ROLLBACK.sh"; exit 1; }
mkdir -p "$SNAP" "$OUT" && cp -a "$LIVE"/. "$SNAP"/ || { echo "✗ 快照失败（线上未动）"; exit 1; }
rm -rf "$SNAP/__pycache__"
(cd "$SNAP" && find . -type f ! -name SHA256SUMS ! -name ROLLBACK.sh -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
(cd "$SNAP" && sha256sum -c --quiet SHA256SUMS) || { echo "✗ 快照校验失败（线上未动）"; exit 1; }
cat > "$SNAP/ROLLBACK.sh" <<RB
#!/usr/bin/env bash
# 回滚到 $TS 快照（赏赐上线前）：删快照里没有的文件（shangci.py、新备份等），按快照还原全部文件，再校验
cd $LIVE && rm -rf __pycache__
python3 - <<'PY'
import os
L, S = "$LIVE", "$SNAP"
for r, ds, fs in os.walk(L):
    for f in fs:
        p = os.path.join(r, f); rel = os.path.relpath(p, L)
        if not os.path.exists(os.path.join(S, rel)): os.remove(p); print("删", rel)
PY
cp -a $SNAP/. $LIVE/ && rm -f $LIVE/SHA256SUMS $LIVE/ROLLBACK.sh
cd $LIVE && sha256sum -c --quiet $SNAP/SHA256SUMS && echo "已回滚到 $TS"
RB
echo "快照：$SNAP（$(wc -l < "$SNAP/SHA256SUMS") 个文件）"
(cd "$LIVE" && sha256sum world.json log.md abm_state.npz ticks.jsonl) > "$OUT/before.sha256"
cd "$LIVE"
# status/month：只读，不取锁（取锁的命令此时会等）
python3 sim.py status > "$OUT/status_0.txt" 2>&1; python3 sim.py month > "$OUT/month_0.txt" 2>&1
python3 "$DEV/tools/deploy_verify_shang.py" "$LIVE" "$DEV" > "$OUT/verify.out" 2>&1 || { cat "$OUT/verify.out"; flock -u 9; echo "✗ 拷贝核对不同（线上未动）"; exit 1; }
tail -1 "$OUT/verify.out"
for f in $FILES; do cp "$DEV/$f" "$LIVE/$f" || die "拷贝 $f 失败"; done
(cd "$LIVE" && sha256sum world.json log.md abm_state.npz ticks.jsonl) > "$OUT/after.sha256"
diff "$OUT/before.sha256" "$OUT/after.sha256" || die "存档变了"
python3 sim.py status > "$OUT/status_1.txt" 2>&1; diff "$OUT/status_0.txt" "$OUT/status_1.txt" || die "status 变了"
python3 sim.py month > "$OUT/month_1.txt" 2>&1; diff "$OUT/month_0.txt" "$OUT/month_1.txt" || die "month 变了"
diff <(ls "$SNAP/backups" | wc -l) <(ls "$LIVE/backups" | wc -l) || die "多出备份"
for f in $FILES; do cmp -s "$DEV/$f" "$LIVE/$f" || die "$f 与 dev 不同"; done
cp world.json "$OUT/world_1.json"
flock -u 9; echo "已放推进锁（以下命令各自取锁）"
python3 sim.py shang set advance 0 --by "$BY_ADV" > "$OUT/set_adv.out" 2>&1 || die "set advance 失败：$(cat $OUT/set_adv.out)"
python3 sim.py shang set nt_neiwan 0 --by "$BY_NT" > "$OUT/set_nt.out" 2>&1 || die "set nt_neiwan 失败：$(cat $OUT/set_nt.out)"
cat "$OUT/set_adv.out" "$OUT/set_nt.out"
python3 sim.py shang show > "$OUT/shang_show.txt" 2>&1
grep -q "\*advance = 0" "$OUT/shang_show.txt" && grep -q "nt_neiwan = 0" "$OUT/shang_show.txt" || die "参数不对"
python3 - "$OUT/world_1.json" "$LIVE/world.json" <<'PY' || die "world 动了不该动的"
import json, sys
a = json.load(open(sys.argv[1], encoding="utf-8")); b = json.load(open(sys.argv[2], encoding="utf-8"))
ch = {k for k in set(a) | set(b) if a.get(k) != b.get(k)}
assert a["turn"] == b["turn"] and a["date"] == b["date"], "回合变了"
assert ch <= {"auto", "shang"}, ch
ak = {k for k in set(a["auto"]) | set(b["auto"]) if a["auto"].get(k) != b["auto"].get(k)}
assert ak <= {"last_kind"}, ak
print("world 只动：", sorted(ch), "；auto 内：", sorted(ak), "；回合 R%d %s；内帑 %s 太仓 %s" % (b["turn"], b["date"], b["nt"], b["tc"]))
PY
cmp -s "$SNAP/ticks.jsonl" ticks.jsonl || die "ticks 变了（不该推进）"
python3 sim.py month > "$OUT/month_2.txt" 2>&1; diff "$OUT/month_0.txt" "$OUT/month_2.txt" || die "month 变了"
echo "✓ 赏赐上线完成 $TS；记录 $OUT；回滚：bash $SNAP/ROLLBACK.sh"
