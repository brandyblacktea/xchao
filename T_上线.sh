#!/usr/bin/env bash
# T 上线（19:41 圣裁「三条建议都照办，可以上线」）：一天三推、每推一月（tri 预设，deadline_mode ticks）＋ 期约账 qi ＋ skip_if_edict 计 --by 圣谕/圣裁/旨。
# 前提（线上=A9 7f80087）→ 快照(+ROLLBACK.sh) → 拷贝上核对 → 换代码 → 代码核对（存档/status/month 不动）→ preset tri、deadline_mode ticks → 期约迁移 → 核对。
# 不推进回合、不 tick、不发消息、不建 routine；任一步失败自动回滚。
set -u
LIVE=${LIVE:-/workspace/xchao-sim}; DEV=${DEV:-/workspace/xchao-sim-dev}; BASEC=${BASEC:-7f80087}; TS=$(date +%Y%m%d-%H%M%S); SNAP=${ARCH:-/workspace/xchao-sim-archive}/$TS-pre-T; OUT=$SNAP-run
CODE="sim.py play.py openedict.py opennorm.py socsim.py zonghui.py auto.py"; FILES="$CODE qi.py GM说明.md"
BY_A="圣裁 2026-10-23 19:41：一天三推、每推一月"
for f in $CODE GM说明.md rules.md; do
  (cd "$DEV" && git show $BASEC:$f) | cmp -s - "$LIVE/$f" || { echo "✗ 线上 $f 不是 A9（$BASEC），停"; exit 1; }
done
[ -e "$LIVE/qi.py" ] && { echo "✗ 线上已有 qi.py，停"; exit 1; }
[ -e "$LIVE/.auto.lock" ] && ! flock -n "$LIVE/.auto.lock" true && { echo "✗ 线上推进锁被占（正在 tick？），停"; exit 1; }
die(){ echo "✗ $*"; echo "回滚…"; bash "$SNAP/ROLLBACK.sh"; exit 1; }
mkdir -p "$SNAP" "$OUT" && cp -a "$LIVE"/. "$SNAP"/ || { echo "✗ 快照失败（线上未动）"; exit 1; }
rm -rf "$SNAP/__pycache__"
(cd "$SNAP" && find . -type f ! -name SHA256SUMS ! -name ROLLBACK.sh -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
(cd "$SNAP" && sha256sum -c --quiet SHA256SUMS) || { echo "✗ 快照校验失败（线上未动）"; exit 1; }
cat > "$SNAP/ROLLBACK.sh" <<RB
#!/usr/bin/env bash
# 回滚到 $TS 快照（T 上线前）：删快照里没有的文件（qi.py、新备份、新收件等），按快照还原全部文件，再校验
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
python3 sim.py status > "$OUT/status_0.txt" 2>&1; python3 sim.py month > "$OUT/month_0.txt" 2>&1
# 1 拷贝上核对（旧命令含 tick/dispatch 与线上现码逐字节同；ABM 开/关/关+open off）
python3 "$DEV/tools/deploy_verify_t.py" "$LIVE" "$DEV" > "$OUT/verify.out" 2>&1 || { cat "$OUT/verify.out"; echo "✗ 拷贝核对不同（线上未动）"; exit 1; }
tail -1 "$OUT/verify.out"
# 2 换代码
for f in $FILES; do cp "$DEV/$f" "$LIVE/$f" || die "拷贝 $f 失败"; done
# 3 代码核对：存档四件不动；status/month 不变；无新备份；代码与 dev 同
(cd "$LIVE" && sha256sum world.json log.md abm_state.npz ticks.jsonl) > "$OUT/after.sha256"
diff "$OUT/before.sha256" "$OUT/after.sha256" || die "存档变了"
python3 sim.py status > "$OUT/status_1.txt" 2>&1; diff "$OUT/status_0.txt" "$OUT/status_1.txt" || die "status 变了"
python3 sim.py month > "$OUT/month_1.txt" 2>&1; diff "$OUT/month_0.txt" "$OUT/month_1.txt" || die "month 变了"
diff <(ls "$SNAP/backups" | wc -l) <(ls "$LIVE/backups" | wc -l) || die "多出备份"
for f in $FILES; do cmp -s "$DEV/$f" "$LIVE/$f" || die "$f 与 dev 不同"; done
cp world.json "$OUT/world_1.json"
# 4 三推预设 + 期限按 tick
python3 sim.py auto preset tri --by "$BY_A" > "$OUT/preset.out" 2>&1 || die "preset tri 失败：$(cat $OUT/preset.out)"
python3 sim.py auto set deadline_mode ticks --by "$BY_A" > "$OUT/set_dl.out" 2>&1 || die "set deadline_mode 失败：$(cat $OUT/set_dl.out)"
python3 sim.py auto show > "$OUT/auto_show_1.json" 2>&1 || die "auto show 失败"
python3 - "$OUT/auto_show_1.json" <<'PY' || die "auto 参数不对"
import json, sys
P = {k: v["值"] for k, v in json.load(open(sys.argv[1], encoding="utf-8"))["参数"].items()}
want = {"cadence": "slots", "tick_slots": ["早", "12:00", "19:00"], "xun_per_tick": 3, "wake_per_tick": 2, "wake_per_day": 6, "wake_person_per_day": 2,
        "piao_wake_per_day": 3, "deadline_mode": "ticks", "dispatch_slots": [], "edict_by_prefixes": ["圣谕", "圣裁", "旨"], "skip_if_edict": 1}
bad = {k: (P.get(k), v) for k, v in want.items() if P.get(k) != v}
assert not bad, bad; print("auto 参数核对：", json.dumps(want, ensure_ascii=False))
PY
# 5 期约迁移（全量）
python3 "$DEV/tools/qi_migrate.py" --dir "$LIVE" --also-liu --apply > "$OUT/qi_migrate.out" 2>&1 || die "期约迁移失败：$(tail -3 $OUT/qi_migrate.out)"
# 6 总核对：不推进；钱粮不动；world 只动 auto/qi/_note/huangchan；ticks 不动；month 不变；status 变动行列出
python3 - "$OUT/world_1.json" "$LIVE/world.json" <<'PY' || die "world 动了不该动的"
import json, sys
a = json.load(open(sys.argv[1], encoding="utf-8")); b = json.load(open(sys.argv[2], encoding="utf-8"))
ch = {k for k in set(a) | set(b) if a.get(k) != b.get(k)}
assert a["turn"] == b["turn"] == 2 and a["date"] == b["date"], "回合变了"
assert ch <= {"auto", "qi", "_note", "huangchan"}, ch
for k in ("tc", "nt", "grain"): assert a.get(k) == b.get(k), k
assert a["zh"] == b["zh"], "总会账变了"
ak = {k for k in set(a["auto"]) | set(b["auto"]) if a["auto"].get(k) != b["auto"].get(k)}
assert ak <= {"cfg", "cfg_log"}, ak
assert len(b["qi"]["items"]) == 6 and not any(e.get("src") == "qi" for e in b["active"]), "期约条数/事项不对"
print("world 只动：", sorted(ch), "；auto 内：", sorted(ak), "；回合 R%d %s；太仓 %s 内帑 %s 总会银 %s" % (b["turn"], b["date"], b["tc"], b["nt"], b["zh"]["cash"]))
PY
cmp -s "$SNAP/ticks.jsonl" ticks.jsonl || die "ticks 变了（不该推进）"
python3 sim.py month > "$OUT/month_2.txt" 2>&1; diff "$OUT/month_0.txt" "$OUT/month_2.txt" || die "month 变了"
python3 sim.py status > "$OUT/status_2.txt" 2>&1
echo "status 变动行："; diff "$OUT/status_0.txt" "$OUT/status_2.txt" | grep '^[<>]' || echo "（无）"
python3 sim.py qi list > "$OUT/qi_list.txt" 2>&1; cat "$OUT/qi_list.txt"
echo "✓ T 上线完成 $TS；记录 $OUT；回滚：bash $SNAP/ROLLBACK.sh"
