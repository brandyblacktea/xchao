#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""阶段 1 J7 灾害来源与撤销隔离验证受控运行器。

仅用于默认关闭的本地隔离候选验证：
1. 在受控上下文内通过 evlog._StepScope.j7_probe_session 开启 J7 事实接缝，并在 finally 中闭合；
2. 不新增任何 sim.py CLI 开关或产品调用入口开关；
3. 严格校验谱系/存档/局次标识、紧凑来源证明（<=2048 B）、J2 真实原始行 SHA-256、
   推进旬优先序归属（settle 取入场时已存在的活动来源，不倒贴同旬后续 random 新灾）、
   以及撤销还原、void 集合与事件高水位不回退。
"""

from __future__ import annotations

import contextlib
import dataclasses
import hashlib
import io
import json
import os
import re
import sys
from typing import Any

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

import evlog  # noqa: E402
import sim  # noqa: E402

MAX_PROOF_BYTES = 2048
OBSERVE_WINDOW_TURNS = 12
_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
_J2_STEP_RE = re.compile(r"^T\d{6}\.\d+$")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


class ProbeValidationError(RuntimeError):
    """隔离验证拒绝异常，携带机器可读错误码。"""

    def __init__(self, code: str, message: str):
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message


@dataclasses.dataclass(frozen=True)
class IsolatedContext:
    """显式预置并校验的谱系、存档与局次隔离标识。"""

    saveLineageId: str
    saveId: str
    epochId: str

    def validate(self) -> None:
        for field_name in ("saveLineageId", "saveId", "epochId"):
            val = getattr(self, field_name, None)
            if not isinstance(val, str) or not _ID_RE.match(val):
                raise ProbeValidationError(
                    "invalid_context",
                    f"隔离标识 {field_name} 缺失或格式非法: {val!r}",
                )

    @classmethod
    def from_dict(cls, raw: dict[str, Any] | None) -> "IsolatedContext":
        if not isinstance(raw, dict):
            raise ProbeValidationError("invalid_context", "缺少隔离上下文对象")
        ctx = cls(
            saveLineageId=raw.get("saveLineageId", ""),
            saveId=raw.get("saveId", ""),
            epochId=raw.get("epochId", ""),
        )
        ctx.validate()
        return ctx


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def encode_proof_bytes(proof: dict[str, Any]) -> bytes:
    """编码紧凑 UTF-8 来源证明并强制执行 2,048 B 上限。"""
    raw = json.dumps(proof, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
    if len(raw) > MAX_PROOF_BYTES:
        raise ProbeValidationError(
            "proof_too_large",
            f"活动来源证明字节数 {len(raw)} 超过上限 {MAX_PROOF_BYTES}",
        )
    return raw


def decode_and_verify_proof(
    proof_bytes: bytes | None,
    *,
    ctx: IsolatedContext,
    expected_sha256: str | None = None,
    voided_txs: set[str] | None = None,
    voided_steps: set[str] | None = None,
    expect_active_proof: bool = False,
) -> dict[str, Any] | None:
    """校验传入的已锁定活动来源证明；有证明必有可信摘要，单侧缺失、摘要不匹配或已作废均拒绝。"""
    ctx.validate()
    if proof_bytes is None and expected_sha256 is None:
        if expect_active_proof:
            raise ProbeValidationError("missing_evidence", "预期存在活动来源但证明与可信摘要均缺失")
        return None
    if proof_bytes is None and expected_sha256 is not None:
        raise ProbeValidationError("missing_evidence", "存在锁内可信摘要但缺少活动来源证明字节")
    if proof_bytes is not None and (not isinstance(expected_sha256, str) or not _SHA256_RE.match(expected_sha256)):
        raise ProbeValidationError("missing_evidence", "有来源证明时必须提供合法的当前锁内可信摘要")

    if not isinstance(proof_bytes, (bytes, bytearray)):
        raise ProbeValidationError("missing_evidence", "来源证明必须为精确字节串")
    data = bytes(proof_bytes)
    if len(data) > MAX_PROOF_BYTES:
        raise ProbeValidationError(
            "proof_too_large",
            f"活动来源证明字节数 {len(data)} 超过上限 {MAX_PROOF_BYTES}",
        )
    actual_sha = sha256_hex(data)
    if actual_sha != expected_sha256:
        raise ProbeValidationError(
            "missing_evidence",
            f"来源证明摘要不匹配（禁止请求体自带或篡改证明）：expected={expected_sha256}, actual={actual_sha}",
        )
    try:
        obj = json.loads(data.decode("utf-8"))
    except Exception as exc:
        raise ProbeValidationError("missing_evidence", f"来源证明 JSON 解析失败: {exc}") from exc
    if not isinstance(obj, dict):
        raise ProbeValidationError("missing_evidence", "来源证明必须为 JSON 对象")

    required_keys = (
        "v",
        "lineageId",
        "saveId",
        "epochId",
        "j2TxStep",
        "birthTurn",
        "birthDate",
        "kind",
        "province",
        "j2LineSha256",
        "openedTurn",
        "expiresTurn",
    )
    for k in required_keys:
        if k not in obj:
            raise ProbeValidationError("missing_evidence", f"来源证明缺少字段: {k}")

    if obj["lineageId"] != ctx.saveLineageId or obj["saveId"] != ctx.saveId or obj["epochId"] != ctx.epochId:
        raise ProbeValidationError("missing_evidence", "来源证明谱系/存档/局次与当前隔离上下文不匹配")
    if obj["kind"] != "disaster" or obj["province"] != "浙江":
        raise ProbeValidationError("missing_evidence", f"来源证明类型或省份非法: {obj.get('kind')}/{obj.get('province')}")
    step_id = obj["j2TxStep"]
    if not isinstance(step_id, str) or not _J2_STEP_RE.match(step_id):
        raise ProbeValidationError("missing_evidence", f"来源证明 j2TxStep 格式非法: {step_id!r}")
    line_sha = obj["j2LineSha256"]
    if not isinstance(line_sha, str) or not _SHA256_RE.match(line_sha):
        raise ProbeValidationError("missing_evidence", "来源证明 j2LineSha256 格式非法")
    if not isinstance(obj["birthTurn"], int) or not isinstance(obj["openedTurn"], int) or not isinstance(obj["expiresTurn"], int):
        raise ProbeValidationError("missing_evidence", "来源证明旬号字段必须为整数")

    tx_id = step_id.split(".", 1)[0]
    if (voided_txs and tx_id in voided_txs) or (voided_steps and step_id in voided_steps):
        raise ProbeValidationError("missing_evidence", f"来源证明引用了已作废步骤 {step_id}")

    return obj


def build_authority_key(ctx: IsolatedContext, j2_tx_step: str, province: str) -> dict[str, str]:
    ctx.validate()
    if not _J2_STEP_RE.match(j2_tx_step):
        raise ProbeValidationError("invalid_j2_step", f"非法 j2_tx_step: {j2_tx_step!r}")
    return {
        "saveLineageId": ctx.saveLineageId,
        "saveId": ctx.saveId,
        "epochId": ctx.epochId,
        "j2TxStep": j2_tx_step,
        "province": province,
    }


def _read_lines_raw(path: str) -> list[tuple[bytes, dict[str, Any]]]:
    if not os.path.exists(path):
        return []
    rows: list[tuple[bytes, dict[str, Any]]] = []
    with open(path, "rb") as f:
        for raw_line in f:
            stripped = raw_line.rstrip(b"\r\n")
            if not stripped:
                continue
            rows.append((stripped, json.loads(stripped.decode("utf-8"))))
    return rows


def _snapshot_evlog_state(world_path: str) -> dict[str, Any]:
    ev_dir = evlog._ev_dir_of(os.path.dirname(os.path.abspath(world_path)))
    cur_path = os.path.join(ev_dir, "cur.jsonl")
    err_path = os.path.join(ev_dir, "errors.jsonl")
    idx_path = os.path.join(ev_dir, "index.json")
    cur_count = len(_read_lines_raw(cur_path))
    err_count = len(_read_lines_raw(err_path))
    arch_before = sorted(evlog.arch_files(ev_dir)) if os.path.isdir(ev_dir) else []
    tx_seq = 0
    if os.path.exists(idx_path):
        with open(idx_path, encoding="utf-8") as f:
            tx_seq = int(json.load(f).get("tx_seq", 0))
    return {
        "ev_dir": ev_dir,
        "cur_count": cur_count,
        "err_count": err_count,
        "arch_before": set(arch_before),
        "tx_seq": tx_seq,
    }


def _collect_new_evlog_lines(world_path: str, pre_state: dict[str, Any]) -> dict[str, Any]:
    ev_dir = pre_state["ev_dir"]
    cur_path = os.path.join(ev_dir, "cur.jsonl")
    err_path = os.path.join(ev_dir, "errors.jsonl")
    idx_path = os.path.join(ev_dir, "index.json")

    arch_after = sorted(evlog.arch_files(ev_dir)) if os.path.isdir(ev_dir) else []
    new_arch_files = [p for p in arch_after if p not in pre_state["arch_before"]]
    cur_rows = _read_lines_raw(cur_path)

    # 若发生轮转，旧 cur.jsonl 中未写入新归档前的新增部分会落入新归档或当前 cur.jsonl；
    # 因此新产生的原始行 = 本次新生成的 arch-*.jsonl 全部行 + 当前 cur.jsonl 全部行（若发生轮转）或切片（未轮转）。
    if new_arch_files:
        new_rows: list[tuple[bytes, dict[str, Any]]] = []
        for ap in new_arch_files:
            new_rows.extend(_read_lines_raw(ap))
        new_rows.extend(cur_rows)
        # 若此前 cur_count > 0，轮转前的旧行可能部分进新归档，按 tx_seq 之后的步或新出现行过滤更精确；
        # 由于同一目录只跑单次命令，且新增行带 id/tx，结合 step 序号或全部读取后按新增步匹配。
    else:
        new_rows = cur_rows[pre_state["cur_count"]:]

    err_rows = _read_lines_raw(err_path)
    new_errors = [obj for _, obj in err_rows[pre_state["err_count"]:]]

    tx_seq = 0
    idx_obj = None
    if os.path.exists(idx_path):
        with open(idx_path, encoding="utf-8") as f:
            idx_obj = json.load(f)
            tx_seq = int(idx_obj.get("tx_seq", 0))

    return {
        "new_rows": new_rows,
        "new_arch_files": [os.path.basename(p) for p in new_arch_files],
        "new_errors": new_errors,
        "tx_seq": tx_seq,
        "index": idx_obj,
    }


def _collect_file_digests(world_dir: str) -> dict[str, dict[str, Any]]:
    digests: dict[str, dict[str, Any]] = {}
    for root, _, files in os.walk(world_dir):
        for fn in sorted(files):
            full = os.path.join(root, fn)
            rel = os.path.relpath(full, world_dir).replace(os.sep, "/")
            with open(full, "rb") as f:
                data = f.read()
            digests[rel] = {"size": len(data), "sha256": sha256_hex(data)}
    return digests


def _is_proof_active_for_turn(proof: dict[str, Any] | None, turn: int, voided_txs: set[str]) -> bool:
    if proof is None:
        return False
    tx_id = proof["j2TxStep"].split(".", 1)[0]
    if tx_id in voided_txs:
        return False
    return proof["openedTurn"] <= turn <= proof["expiresTurn"]


def run_isolated_cli(
    world_path: str,
    argv: list[str],
    *,
    ctx: IsolatedContext,
    incoming_proof_bytes: bytes | None = None,
    expected_proof_sha256: str | None = None,
    known_voided_txs: set[str] | None = None,
    expected_voided_txs: list[str] | set[str] | None = None,
    expect_active_proof: bool = False,
    fail_sink: bool = False,
    mutate_mode: str | None = None,
    proof_seq_base: int = 0,
    rotate_bytes: int | None = None,
) -> dict[str, Any]:
    """在受控开关内运行真实 sim.py CLI 命令，并执行来源出生、有界证明、归属或撤销核验。"""
    ctx.validate()
    voided_txs = set(known_voided_txs or set())
    active_proof = decode_and_verify_proof(
        incoming_proof_bytes,
        ctx=ctx,
        expected_sha256=expected_proof_sha256,
        voided_txs=voided_txs,
        expect_active_proof=expect_active_proof,
    )

    world_dir = os.path.dirname(os.path.abspath(world_path))
    input_files = sorted(_collect_file_digests(world_dir).keys())
    cmd_name = argv[0] if argv else ""
    pre_state = _snapshot_evlog_state(world_path)

    captured_facts: list[dict[str, Any]] = []

    def _sink(ev: dict[str, Any]) -> None:
        if fail_sink:
            raise RuntimeError("injected_j7_sink_failure")
        captured_facts.append(ev)

    old_argv = sys.argv
    old_rotate_bytes = evlog.ROTATE_BYTES
    out_buf = io.StringIO()
    err_buf = io.StringIO()
    rc = 0
    probe_exc: Exception | None = None

    try:
        if rotate_bytes is not None and rotate_bytes > 0:
            evlog.ROTATE_BYTES = int(rotate_bytes)
        sys.argv = ["sim.py", "--world", world_path] + list(argv)
        with contextlib.redirect_stdout(out_buf), contextlib.redirect_stderr(err_buf):
            with evlog._StepScope.j7_probe_session(_sink):
                try:
                    sim.main()
                except SystemExit as se:
                    code = se.code
                    rc = int(code) if isinstance(code, int) else (1 if code else 0)
    except Exception as exc:
        rc = 1
        probe_exc = exc
    finally:
        sys.argv = old_argv
        evlog.ROTATE_BYTES = old_rotate_bytes

    if probe_exc is not None:
        raise ProbeValidationError("engine_probe_failed", f"隔离事务执行失败: {probe_exc}") from probe_exc

    post = _collect_new_evlog_lines(world_path, pre_state)
    new_errors = post["new_errors"]
    if new_errors and mutate_mode != "allow_j2_error_commit":
        raise ProbeValidationError("j2_error_present", f"检测到新增 J2 错误: {new_errors}")

    if rc != 0:
        raise ProbeValidationError("cli_nonzero_exit", f"CLI 退出码非零 ({rc}): {err_buf.getvalue() or out_buf.getvalue()}")

    # 撤销分支：仅统计本次新增 cur.jsonl 中的 void 行（绝不计入旧归档历史记录），
    # 强制要求提供锁内受信配对快照确定的非空 expected_voided_txs，
    # 拒绝缺省基准、重复/缺失/多余/错误 void 及 void_unknown，并校验高水位不回退。
    if cmd_name == "undo":
        cur_path = os.path.join(pre_state["ev_dir"], "cur.jsonl")
        cur_new_rows = _read_lines_raw(cur_path)[pre_state["cur_count"]:]
        void_unknowns = [obj for _, obj in cur_new_rows if "void_unknown" in obj]
        new_voids = [obj["void"] for _, obj in cur_new_rows if "void" in obj]
        new_voids_set = set(new_voids)
        if mutate_mode != "skip_void_check":
            if expected_voided_txs is None:
                raise ProbeValidationError("missing_expected_voids", "撤销核验必须提供锁内受信配对快照确定的期望作废集合")
            exp_list = list(expected_voided_txs)
            exp_set = set(exp_list)
            if not exp_set or any(not isinstance(t, str) or not re.match(r"^T\d{6}$", t) for t in exp_set):
                raise ProbeValidationError("missing_expected_voids", f"期望作废集合为空或格式非法: {expected_voided_txs!r}")
            if void_unknowns:
                raise ProbeValidationError("void_unknown", f"撤销产生 void_unknown: {void_unknowns}")
            if not new_voids:
                raise ProbeValidationError("incomplete_void", "撤销未产生任何有效 void 记录")
            if len(new_voids) != len(new_voids_set):
                raise ProbeValidationError("duplicate_void", f"撤销产生重复 void 记录: {new_voids}")
            if new_voids_set != exp_set:
                raise ProbeValidationError(
                    "void_set_mismatch",
                    f"撤销作废集合与受信配对快照期望不符: expected={sorted(exp_set)}, actual={sorted(new_voids_set)}",
                )
        if post["tx_seq"] < pre_state["tx_seq"]:
            raise ProbeValidationError(
                "watermark_regressed",
                f"撤销导致高水位回退: {pre_state['tx_seq']} -> {post['tx_seq']}",
            )
        return {
            "cmd": cmd_name,
            "rc": rc,
            "stdout": out_buf.getvalue(),
            "stderr": err_buf.getvalue(),
            "input_files": input_files,
            "voided_txs": new_voids,
            "void_unknowns": void_unknowns,
            "high_watermark_tx_seq": post["tx_seq"],
            "new_arch_files": post["new_arch_files"],
            "new_errors": new_errors,
            "file_digests": _collect_file_digests(world_dir),
            "captured_facts": captured_facts,
        }

    # 非撤销命令：校验新写入的 J2 行并按真实步序做出生与归属验证
    new_rows = post["new_rows"]
    step_rows_by_id: dict[str, list[tuple[bytes, dict[str, Any]]]] = {}
    for raw_bytes, obj in new_rows:
        if "id" in obj and "k" in obj:
            step_rows_by_id.setdefault(obj["id"], []).append((raw_bytes, obj))
        if "void" in obj:
            voided_txs.add(obj["void"])

    # 将每个事实精确绑定到唯一且真实的 J2 random+exo 行
    facts_by_step: dict[str, tuple[dict[str, Any], bytes, dict[str, Any]]] = {}
    for fact in captured_facts:
        sid = fact["j2_tx_step"]
        matches = step_rows_by_id.get(sid) or []
        if len(matches) != 1:
            raise ProbeValidationError(
                "missing_evidence",
                f"J2 输出中未找到唯一的事实步 {sid}（匹配数={len(matches)}）",
            )
        raw_bytes, step_obj = matches[0]
        if step_obj.get("k") != "random" or step_obj.get("rk") != "exo" or step_obj.get("turn") != fact["turn"]:
            raise ProbeValidationError(
                "missing_evidence",
                f"J2 步 {sid} 元数据与随机灾事实不匹配: {step_obj}",
            )
        facts_by_step[sid] = (fact, raw_bytes, step_obj)

    births: list[dict[str, Any]] = []
    attributions: list[dict[str, Any]] = []
    seen_birth_keys: set[tuple[str, str, str, str, str]] = set()
    if active_proof is not None:
        seen_birth_keys.add((
            ctx.saveLineageId,
            ctx.saveId,
            ctx.epochId,
            active_proof["j2TxStep"],
            active_proof["province"],
        ))

    seen_settle_turns: set[int] = set()
    seq_counter = proof_seq_base
    if active_proof is not None and isinstance(active_proof.get("seq"), int):
        seq_counter = max(seq_counter, active_proof["seq"])

    # 仅遍历本次新生成的事务（tx_seq > pre_state["tx_seq"]）或本次切片中的步骤
    ordered_steps = []
    for raw_bytes, obj in new_rows:
        if "id" in obj and "k" in obj:
            tx_num = int(obj["tx"][1:]) if isinstance(obj.get("tx"), str) and obj["tx"].startswith("T") else 0
            if not post["new_arch_files"] or tx_num > pre_state["tx_seq"]:
                ordered_steps.append((raw_bytes, obj))

    # 若发生变异：把归属改为取 settle 后同一事务内的最新灾
    pending_post_settle_by_turn: dict[int, dict[str, Any]] = {}
    if mutate_mode == "attribute_latest_after_settle":
        for _, step_obj in ordered_steps:
            sid = step_obj["id"]
            if sid in facts_by_step:
                fact, raw_bytes, _ = facts_by_step[sid]
                pending_post_settle_by_turn[step_obj["turn"]] = {
                    "j2TxStep": sid,
                    "birthTurn": step_obj["turn"],
                    "province": fact["province"],
                    "j2LineSha256": sha256_hex(raw_bytes),
                }

    for raw_bytes, step_obj in ordered_steps:
        sid = step_obj["id"]
        k = step_obj.get("k")
        turn = step_obj.get("turn")

        # 1. settle 阶段：只认入场时已存在的活动来源，每旬只作一个归属断言
        if k == "settle" and isinstance(turn, int):
            if turn not in seen_settle_turns:
                seen_settle_turns.add(turn)
                if mutate_mode == "attribute_latest_after_settle" and turn in pending_post_settle_by_turn:
                    mut_src = pending_post_settle_by_turn[turn]
                    attributions.append({
                        "settleTurn": turn,
                        "settleJ2Step": sid,
                        "sourceKey": build_authority_key(ctx, mut_src["j2TxStep"], mut_src["province"]),
                        "j2LineSha256": mut_src["j2LineSha256"],
                    })
                elif _is_proof_active_for_turn(active_proof, turn, voided_txs):
                    assert active_proof is not None
                    attributions.append({
                        "settleTurn": turn,
                        "settleJ2Step": sid,
                        "sourceKey": build_authority_key(ctx, active_proof["j2TxStep"], active_proof["province"]),
                        "j2LineSha256": active_proof["j2LineSha256"],
                    })

        # 2. random 阶段：只有真实命中浙江灾的结构化事实能开新链
        if sid in facts_by_step:
            fact, fact_raw, _ = facts_by_step[sid]
            auth_tuple = (ctx.saveLineageId, ctx.saveId, ctx.epochId, sid, fact["province"])
            if auth_tuple not in seen_birth_keys:
                seen_birth_keys.add(auth_tuple)
                seq_counter += 1
                line_sha = sha256_hex(fact_raw)
                new_proof = {
                    "v": 1,
                    "lineageId": ctx.saveLineageId,
                    "saveId": ctx.saveId,
                    "epochId": ctx.epochId,
                    "j2TxStep": sid,
                    "birthTurn": fact["turn"],
                    "birthDate": fact["date"],
                    "kind": fact["kind"],
                    "province": fact["province"],
                    "j2LineSha256": line_sha,
                    "openedTurn": fact["turn"],
                    "expiresTurn": fact["turn"] + OBSERVE_WINDOW_TURNS,
                    "seq": seq_counter,
                }
                encode_proof_bytes(new_proof)
                active_proof = new_proof
                births.append({
                    "authorityKey": build_authority_key(ctx, sid, fact["province"]),
                    "birthTurn": fact["turn"],
                    "birthDate": fact["date"],
                    "j2LineSha256": line_sha,
                    "proof": new_proof,
                })

    active_proof_bytes = encode_proof_bytes(active_proof) if active_proof is not None else None
    active_proof_sha = sha256_hex(active_proof_bytes) if active_proof_bytes is not None else None

    return {
        "cmd": cmd_name,
        "rc": rc,
        "stdout": out_buf.getvalue(),
        "stderr": err_buf.getvalue(),
        "input_files": input_files,
        "births": births,
        "attributions": attributions,
        "active_proof": active_proof,
        "active_proof_json": active_proof_bytes.decode("utf-8") if active_proof_bytes is not None else None,
        "active_proof_sha256": active_proof_sha,
        "active_proof_size": len(active_proof_bytes) if active_proof_bytes is not None else 0,
        "high_watermark_tx_seq": post["tx_seq"],
        "new_arch_files": post["new_arch_files"],
        "new_errors": new_errors,
        "new_j2_step_ids": [obj["id"] for _, obj in ordered_steps],
        "file_digests": _collect_file_digests(world_dir),
        "captured_facts": captured_facts,
    }


def _cli_main() -> int:
    raw_req = sys.stdin.read()
    req = json.loads(raw_req)
    ctx = IsolatedContext.from_dict(req.get("ctx"))
    proof_b64 = req.get("incomingProofJson")
    proof_bytes = proof_b64.encode("utf-8") if isinstance(proof_b64, str) else None
    res = run_isolated_cli(
        req["worldPath"],
        req["argv"],
        ctx=ctx,
        incoming_proof_bytes=proof_bytes,
        expected_proof_sha256=req.get("expectedProofSha256"),
        known_voided_txs=set(req.get("knownVoidedTxs") or []),
        expected_voided_txs=req.get("expectedVoidedTxs"),
        expect_active_proof=bool(req.get("expectActiveProof", False)),
        fail_sink=bool(req.get("failSink", False)),
        mutate_mode=req.get("mutateMode"),
        proof_seq_base=int(req.get("proofSeqBase", 0)),
        rotate_bytes=req.get("rotateBytes"),
    )
    sys.stdout.write(json.dumps(res, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(_cli_main())
    except ProbeValidationError as pve:
        sys.stderr.write(json.dumps({"error": pve.code, "message": pve.message}, ensure_ascii=False) + "\n")
        sys.exit(2)
    except Exception as exc:
        sys.stderr.write(json.dumps({"error": "unexpected_error", "message": str(exc)}, ensure_ascii=False) + "\n")
        sys.exit(1)
