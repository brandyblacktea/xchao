"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  advanceRecovery,
  clearRecovery,
  decideRecovery,
  makeFileFingerprint,
  newRecoveryRecord,
  readRecovery,
  writeRecovery,
  type ImportRecoveryRecord,
  type ImportStatusSnapshot,
  type RecoveryDecision,
  type StatusFetch,
  type StorageLike,
} from "@/lib/portrait/import-recovery";

/**
 * 存档列表与新开一朝（SPEC §4.10 的「我的朝代」上半部）。
 *
 * 开一朝 = 落一行 `save` + 引擎跑一次 `init`，初始档与 `python3 sim.py init`
 * 逐字节一致（W1 的 `createSave`）。这里只负责把它做成能点的界面。
 *
 * ## 导入的恢复路径（审阅 R17-6）
 *
 * 旧实现每次选文件都 `begin`，`importId` 只是局部变量：服务端 commit 已成功、
 * 浏览器只丢了响应时，用户重新选同一文件就又建了一档。现在：
 *
 * 1. `begin` 成功后、传第一片之前，把「当前用户 + 文件指纹 + importId + 阶段」
 *    写进 localStorage（键按用户隔离，刷新后仍在）；
 * 2. 刷新/失败/重选文件时**先查** `GET /api/saves/import?importId=`：
 *    - `committed` → 取原回执（同一 saveId），不重新建档；
 *    - `ready` → 重试同一个 commit；
 *    - `open` → 用 `status.received.length` 从断点续传缺片；
 * 3. 失败时把**原始错误文本**（如 `Failed to fetch`）留在页面与记录里；
 * 4. 只有确认完成、明确取消或明确「另导入一份」才清理记录。换文件必须经用户
 *    明确选择，不按文件 hash 全局去重（玩家可以有意另导入一份）。
 *
 * 判定规则本身在 `src/lib/portrait/import-recovery.ts`（纯逻辑、有单测）；
 * 这里只负责 DOM、localStorage 与真实 HTTP。
 */

interface SaveRow {
  id: string;
  name: string;
  turn: number | null;
  date: string | null;
  version: number;
  updatedAt: string;
}

/** 分片大小：1.5 MiB，与服务端 2 MiB 硬限留足 multipart 开销。 */
const CHUNK_SIZE = 1.5 * 1024 * 1024;

interface PreparedFile {
  file: File;
  chunks: Uint8Array[];
  chunkHashes: string[];
  archiveSha256: string;
  fingerprint: ReturnType<typeof makeFileFingerprint>;
}

interface CommitReceipt {
  id: string;
  replayed?: boolean;
}

/** 恢复卡片：`decision` 为 null 表示还在查服务端状态。 */
interface RecoveryView {
  record: ImportRecoveryRecord;
  decision: RecoveryDecision | null;
}

/** 换文件后要用户明确选一次，不允许悄悄续传或悄悄另建。 */
type PendingChoice =
  | { kind: "mismatch"; record: ImportRecoveryRecord; prepared: PreparedFile }
  | { kind: "committed-new-file"; record: ImportRecoveryRecord; prepared: PreparedFile; saveId: string };

function browserStorage(): StorageLike | null {
  // SSR/隐私模式下 localStorage 可能不存在或抛错；拿不到就退化成「无恢复记录」。
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

async function sha256Hex(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = await crypto.subtle.digest("SHA-256", view as unknown as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 读文件 → 分片 → 每片/整包 sha256 → 指纹。 */
async function prepareFile(file: File): Promise<PreparedFile> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) chunks.push(bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length)));
  if (chunks.length === 0) throw new Error("文件是空的，不能导入");
  const chunkHashes = await Promise.all(chunks.map((c) => sha256Hex(c)));
  const archiveSha256 = await sha256Hex(bytes);
  return {
    file,
    chunks,
    chunkHashes,
    archiveSha256,
    fingerprint: makeFileFingerprint({
      name: file.name,
      size: file.size,
      lastModified: file.lastModified,
      sha256: archiveSha256,
    }),
  };
}

/** 查批次状态。网络错误原样保留（"Failed to fetch"），交给判定层决定清不清记录。 */
async function fetchImportStatus(importId: string): Promise<StatusFetch> {
  try {
    const res = await fetch(`/api/saves/import?importId=${encodeURIComponent(importId)}`, { cache: "no-store" });
    let body: { ok?: boolean; data?: ImportStatusSnapshot; error?: string };
    try {
      body = (await res.json()) as typeof body;
    } catch {
      return { snapshot: null, error: `查询导入状态失败（HTTP ${res.status}，响应不是 JSON）`, httpStatus: res.status };
    }
    if (!body.ok || !body.data) {
      return { snapshot: null, error: body.error ?? `查询导入状态失败（HTTP ${res.status}）`, httpStatus: res.status };
    }
    return { snapshot: body.data, error: null, httpStatus: res.status };
  } catch (err) {
    return { snapshot: null, error: err instanceof Error ? err.message : String(err), httpStatus: null };
  }
}

export function SaveList({ userId }: { userId: string }) {
  const [rows, setRows] = useState<SaveRow[]>([]);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [transfer, setTransfer] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [recovery, setRecovery] = useState<RecoveryView | null>(null);
  const [pendingChoice, setPendingChoice] = useState<PendingChoice | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const reload = useCallback(async (): Promise<void> => {
    const res = await fetch("/api/saves");
    const body = (await res.json()) as { ok: boolean; data?: SaveRow[]; error?: string };
    if (body.ok && body.data) setRows(body.data);
    else setError(body.error ?? "读取存档失败");
    setLoading(false);
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  // 刷新后恢复入口：有本用户的记录就先查服务端状态，再把卡片显示出来。
  // 不在挂载时自动完成/自动提交——要用户点「继续/确认」才动，避免静默建档。
  useEffect(() => {
    const record = readRecovery(browserStorage(), userId);
    if (!record) return;
    setRecovery({ record, decision: null });
    let cancelled = false;
    void (async () => {
      const fetched = await fetchImportStatus(record.importId);
      if (cancelled) return;
      const decision = decideRecovery({ currentUserId: userId, record, status: fetched, selection: null });
      if (decision.action === "ignore") {
        setRecovery(null);
        return;
      }
      if (decision.action === "missing") {
        clearRecovery(browserStorage(), userId);
        setRecovery(null);
        setMessage(decision.message);
        return;
      }
      setRecovery({ record, decision });
    })();
    return () => {
      cancelled = true;
    };
  }, [userId]);

  /** 导出：建会话 → 逐片下载并校验 → 组装成文件。 */
  async function exportSave(row: SaveRow): Promise<void> {
    setTransfer(`导出「${row.name}」`);
    setMessage(null);
    setError(null);
    try {
      const created = await fetch(`/api/saves/${row.id}/export/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chunkSize: 1.5 * 1024 * 1024 }),
      });
      const body = (await created.json()) as {
        ok: boolean;
        data?: {
          sessionId: string; archiveSha256: string; totalBytes: number;
          chunks: { index: number; length: number; sha256: string }[];
        };
        error?: string;
      };
      if (!body.ok || !body.data) throw new Error(body.error ?? "建立导出会话失败");
      const manifest = body.data;
      const parts: BlobPart[] = [];
      for (const c of manifest.chunks) {
        setTransfer(`导出「${row.name}」：${c.index + 1}/${manifest.chunks.length}`);
        const res = await fetch(`/api/saves/${row.id}/export/sessions/${manifest.sessionId}/chunks/${c.index}`);
        if (!res.ok) throw new Error(`第 ${c.index + 1} 片下载失败`);
        const bytes = await res.arrayBuffer();
        if (bytes.byteLength !== c.length) throw new Error(`第 ${c.index + 1} 片长度不符`);
        if (await sha256Hex(bytes) !== c.sha256) throw new Error(`第 ${c.index + 1} 片校验失败`);
        parts.push(bytes);
      }
      const blob = new Blob(parts, { type: "application/json" });
      if (blob.size !== manifest.totalBytes) throw new Error("整包长度不符");
      if (await sha256Hex(await blob.arrayBuffer()) !== manifest.archiveSha256) throw new Error("整包校验失败");
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `${row.name}-${row.id.slice(0, 8)}.xchao.json`;
      a.click();
      URL.revokeObjectURL(a.href);
      setMessage(`「${row.name}」已导出（${(blob.size / 1024 / 1024).toFixed(1)} MB，${manifest.chunks.length} 片）`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTransfer(null);
    }
  }

  /** 记录当前导入失败（保留原始错误文本；刷新后仍能看到）。 */
  function markFailed(importId: string, errorText: string): ImportRecoveryRecord | null {
    const storage = browserStorage();
    const current = readRecovery(storage, userId);
    if (!current || current.importId !== importId) return null;
    const next = advanceRecovery(current, { phase: "failed", lastError: errorText, now: Date.now() });
    writeRecovery(storage, next);
    return next;
  }

  /** 记下「正在提交」阶段（仍保留记录：回执可能丢）。 */
  function markCommitting(record: ImportRecoveryRecord): void {
    if (!writeRecovery(browserStorage(), advanceRecovery(record, { phase: "committing", now: Date.now() }))) {
      throw new Error("浏览器无法保存导入恢复信息，本次尚未提交建档。请允许浏览器存储后检查恢复。");
    }
  }

  /** 确认完成：清理记录、提示回执、刷新列表。 */
  function finishImport(saveId: string, replayed: boolean): void {
    clearRecovery(browserStorage(), userId);
    setRecovery(null);
    setPendingChoice(null);
    setError(null);
    setMessage(`导入完成：${saveId.slice(0, 8)}${replayed ? "（重试回执）" : ""}`);
    void reload();
  }

  async function postBegin(prepared: PreparedFile): Promise<string> {
    const res = await fetch("/api/saves/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        phase: "begin",
        totalChunks: prepared.chunks.length,
        totalBytes: prepared.file.size,
        archiveSha256: prepared.archiveSha256,
        chunkHashes: prepared.chunkHashes,
        name: prepared.file.name.replace(/\.(json)$/i, "") || "导入档",
      }),
    });
    const body = (await res.json()) as { ok: boolean; data?: { importId: string }; error?: string };
    if (!body.ok || !body.data) throw new Error(body.error ?? "开始导入失败");
    return body.data.importId;
  }

  /**
   * 逐片上传；服务端严格按序。
   *
   * 某一片的响应丢了不等于没传上去：出错后**重查 status**，按服务端已收片
   * （`received.length`）继续；同一片最多重试一次，仍失败才如实报错。
   */
  async function uploadChunks(
    importId: string,
    prepared: PreparedFile,
    startIndex: number,
    label: string,
  ): Promise<void> {
    let index = startIndex;
    let failures = 0;
    while (index < prepared.chunks.length) {
      setTransfer(`${label}：${index + 1}/${prepared.chunks.length}`);
      try {
        const form = new FormData();
        form.set("phase", "chunk");
        form.set("importId", importId);
        form.set("index", String(index));
        form.set("sha256", prepared.chunkHashes[index]!);
        form.set("file", new File([new Uint8Array(prepared.chunks[index]!)], `part-${index}`, { type: "application/octet-stream" }));
        const res = await fetch("/api/saves/import", { method: "POST", body: form });
        const body = (await res.json()) as { ok: boolean; error?: string };
        if (!body.ok) throw new Error(body.error ?? `第 ${index + 1} 片上传失败`);
        index += 1;
        failures = 0;
      } catch (err) {
        failures += 1;
        const fetched = await fetchImportStatus(importId);
        const snapshot = fetched.snapshot;
        // 服务端已收满/已提交：别重复传，交给 commit 重放或收尾。
        if (snapshot?.status === "ready" || snapshot?.status === "committed") return;
        // 本片其实已经被服务端收下（只是响应丢了）：从下一片继续。
        if (snapshot && snapshot.status === "open" && snapshot.received.length > index) {
          index = snapshot.received.length;
          failures = 0;
          continue;
        }
        if (failures >= 2) throw err;
        // 未收下：同一片再试一次（循环下一轮）。
      }
    }
  }

  async function sendCommit(importId: string): Promise<CommitReceipt> {
    const res = await fetch("/api/saves/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ phase: "commit", importId }),
    });
    const body = (await res.json()) as { ok: boolean; data?: CommitReceipt; error?: string };
    if (!body.ok || !body.data) throw new Error(body.error ?? "提交导入失败");
    return body.data;
  }

  /** 新批次：begin → **先落恢复记录** → 传片 → commit。 */
  async function startNewImport(prepared: PreparedFile): Promise<void> {
    setTransfer(`导入「${prepared.file.name}」：建批次`);
    const importId = await postBegin(prepared);
    const record = newRecoveryRecord({
      userId,
      importId,
      fingerprint: prepared.fingerprint,
      totalChunks: prepared.chunks.length,
      archiveSha256: prepared.archiveSha256,
      now: Date.now(),
    });
    if (!writeRecovery(browserStorage(), record)) {
      // 尚未传片或提交，新批次没有正式存档；清理失败可由服务端TTL回收。
      try { await cancelRemote(importId); } catch { /* 不影响尚未建档的判定。 */ }
      throw new Error("浏览器无法保存导入恢复信息，本次未开始上传或建档。请允许浏览器存储后重试。");
    }
    try {
      await uploadChunks(importId, prepared, 0, `导入「${prepared.file.name}」`);
      markCommitting(record);
      setTransfer(`导入「${prepared.file.name}」：提交`);
      const receipt = await sendCommit(importId);
      finishImport(receipt.id, Boolean(receipt.replayed));
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      const failed = markFailed(importId, text);
      if (failed) setRecovery({ record: failed, decision: { action: "check" } });
      throw err;
    }
  }

  /** 续传缺片（服务端从 `nextIndex` 起按序收）。 */
  async function resumeImport(record: ImportRecoveryRecord, prepared: PreparedFile, nextIndex: number): Promise<void> {
    try {
      await uploadChunks(record.importId, prepared, nextIndex, `导入「${prepared.file.name}」`);
      markCommitting(record);
      setTransfer(`导入「${prepared.file.name}」：提交`);
      const receipt = await sendCommit(record.importId);
      finishImport(receipt.id, Boolean(receipt.replayed));
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      const failed = markFailed(record.importId, text);
      if (failed) setRecovery({ record: failed, decision: { action: "check" } });
      throw err;
    }
  }

  /** 分片已齐：重试同一个 commit（服务端会返回同一回执）。 */
  async function retryCommit(record: ImportRecoveryRecord): Promise<void> {
    setTransfer(`导入「${record.fingerprint.name}」：重试提交`);
    try {
      const receipt = await sendCommit(record.importId);
      finishImport(receipt.id, true);
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      const failed = markFailed(record.importId, text);
      if (failed) setRecovery({ record: failed, decision: { action: "check" } });
      throw err;
    }
  }

  /** 取消也须确认结果：已提交就取原回执，响应不明则保留恢复记录。 */
  async function cancelRemote(importId: string): Promise<{ status: "cancelled" | "committed"; result?: { id: string } }> {
    const res = await fetch("/api/saves/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ phase: "cancel", importId }),
    });
    const body = (await res.json()) as {
      ok: boolean;
      data?: { status: "cancelled" | "committed"; result?: { id: string } };
      error?: string;
    };
    if (!body.ok || !body.data) throw new Error(body.error ?? "未能确认取消结果，请检查恢复。");
    if (body.data.status === "committed" && body.data.result?.id) return body.data;
    if (body.data.status === "cancelled") return body.data;
    throw new Error("服务端未确认取消或完成回执，请保留恢复记录后重试检查。");
  }

  /** 统一包一层：错误原文照实显示，并把恢复卡片重新挂到记录上。 */
  async function runAttempt(label: string, attempt: () => Promise<void>): Promise<void> {
    setTransfer(label);
    setError(null);
    try {
      await attempt();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      const record = readRecovery(browserStorage(), userId);
      setRecovery(record ? { record, decision: { action: "check" } } : null);
    } finally {
      setTransfer(null);
    }
  }

  /** 检查恢复：只读 status，按判定推进；committed 取回执，ready 重试 commit。 */
  async function handleCheckRecovery(record: ImportRecoveryRecord): Promise<void> {
    await runAttempt("检查上次导入的状态…", async () => {
      const fetched = await fetchImportStatus(record.importId);
      const decision = decideRecovery({ currentUserId: userId, record, status: fetched, selection: null });
      if (decision.action === "missing") {
        clearRecovery(browserStorage(), userId);
        setRecovery(null);
        setMessage(decision.message);
        return;
      }
      if (decision.action === "use-receipt") {
        finishImport(decision.saveId, true);
        return;
      }
      if (decision.action === "status-unknown") setError(decision.error);
      if (decision.action === "retry-commit") {
        await retryCommit(record);
        return;
      }
      setRecovery({ record, decision });
    });
  }

  /** 放弃：服务端 cancel + 清本地记录。 */
  async function discard(record: ImportRecoveryRecord): Promise<void> {
    await runAttempt("放弃上次导入…", async () => {
      const outcome = await cancelRemote(record.importId);
      if (outcome.status === "committed") {
        finishImport(outcome.result!.id, true);
        return;
      }
      clearRecovery(browserStorage(), userId);
      setRecovery(null);
      setPendingChoice(null);
      setMessage("已放弃上次未完成的导入。");
    });
  }

  /** 明确「另导入一份」：清掉旧记录并打开文件选择框（不 await，保住用户手势）。 */
  function startFresh(record: ImportRecoveryRecord): void {
    clearRecovery(browserStorage(), userId);
    setRecovery(null);
    setPendingChoice(null);
    setMessage("请选择要另导入的存档文件。");
    // 用户已明确选择另导入一份；旧批次取消未确认时仍须如实提示。
    void cancelRemote(record.importId).catch(() => {
      setMessage("已选择另导入一份；上次导入的取消尚未确认，请同时核对存档列表。");
    });
    fileInputRef.current?.click();
  }

  /** 用户选择「另导入这份」：旧批次取消，所选文件走全新导入。 */
  async function importAsNewChoice(choice: PendingChoice): Promise<void> {
    await runAttempt(`导入「${choice.prepared.file.name}」`, async () => {
      const outcome = await cancelRemote(choice.record.importId);
      clearRecovery(browserStorage(), userId);
      setPendingChoice(null);
      if (choice.kind === "committed-new-file") {
        setMessage(`上次导入已完成（存档 ${choice.saveId.slice(0, 8)}）；正在另导入所选文件。`);
      } else if (outcome.status === "committed") {
        setMessage(`上次导入已完成（存档 ${outcome.result!.id.slice(0, 8)}）；正在按你的选择另导入文件。`);
      }
      await startNewImport(choice.prepared);
    });
  }

  /** 文件选择框的统一入口：有记录先查 status，再按判定恢复或另起。 */
  async function onFileSelected(file: File): Promise<void> {
    setMessage(null);
    setPendingChoice(null);
    await runAttempt(`导入「${file.name}」`, async () => {
      const prepared = await prepareFile(file);
      const storage = browserStorage();
      const existing = readRecovery(storage, userId);
      if (!existing) {
        await startNewImport(prepared);
        return;
      }

      setTransfer(`导入「${file.name}」：检查上次批次`);
      const fetched = await fetchImportStatus(existing.importId);
      const decision = decideRecovery({
        currentUserId: userId,
        record: existing,
        status: fetched,
        selection: prepared.fingerprint,
      });

      switch (decision.action) {
        case "ignore":
          await startNewImport(prepared);
          return;
        case "check":
          setRecovery({ record: existing, decision });
          return;
        case "status-unknown":
          setRecovery({ record: existing, decision });
          setError(decision.error);
          return;
        case "missing":
          clearRecovery(storage, userId);
          setRecovery(null);
          setMessage(decision.message);
          await startNewImport(prepared);
          return;
        case "use-receipt":
          finishImport(decision.saveId, true);
          return;
        case "committed-new-file":
          setRecovery(null);
          setMessage(decision.message);
          setPendingChoice({ kind: "committed-new-file", record: existing, prepared, saveId: decision.saveId });
          return;
        case "retry-commit":
          setRecovery({ record: existing, decision });
          await retryCommit(existing);
          return;
        case "resume":
          setRecovery({ record: existing, decision });
          await resumeImport(existing, prepared, decision.nextIndex);
          return;
        case "need-file":
          setRecovery({ record: existing, decision });
          return;
        case "mismatch":
          setRecovery(null);
          setPendingChoice({ kind: "mismatch", record: existing, prepared });
          return;
      }
    });
  }

  async function create(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/saves", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": `new-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        },
        body: JSON.stringify({ name: name.trim() || "新朝" }),
      });
      const body = (await res.json()) as { ok: boolean; data?: { id: string }; error?: string };
      if (!body.ok || !body.data) throw new Error(body.error ?? "建档失败");
      window.location.href = `/court/${body.data.id}`;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  function recoverySummary(record: ImportRecoveryRecord, decision: RecoveryDecision | null): string {
    if (!decision) return "正在查询服务端批次状态…";
    switch (decision.action) {
      case "ignore":
        return "恢复记录已失效。";
      case "check":
        return record.lastError
          ? `上次导入失败：${record.lastError}。服务端可能已经收下了完成结果，可以检查恢复。`
          : "还没确认服务端批次状态。";
      case "status-unknown":
        return `无法确认上次导入的状态：${decision.error}`;
      case "missing":
        return decision.message;
      case "use-receipt":
        return `上次导入其实已经完成（存档 ${decision.saveId.slice(0, 8)}），重试不会重复建档。`;
      case "committed-new-file":
        return decision.message;
      case "retry-commit":
        return "分片已全部传到服务端，只差最后一步提交确认。";
      case "need-file":
        return `已收到 ${decision.received}/${decision.totalChunks} 片。请重新选择同一文件，从断点继续上传。`;
      case "resume":
        return `已收到 ${decision.nextIndex}/${decision.totalChunks} 片，选择同一文件后继续。`;
      case "mismatch":
        return "所选文件与上次未完成的导入不一致。";
    }
  }

  function actionButton(key: string, label: string, onClick: () => void, primary = false) {
    return (
      <button
        key={key}
        type="button"
        disabled={transfer !== null}
        onClick={onClick}
        className={
          primary
            ? "border border-[var(--color-cinnabar)]/60 bg-[var(--color-cinnabar)]/90 px-3 py-1 text-xs text-[var(--color-paper)] disabled:opacity-40"
            : "border border-[var(--color-gold)]/40 px-3 py-1 text-xs hover:border-[var(--color-gold)] disabled:opacity-40"
        }
      >
        {label}
      </button>
    );
  }

  function recoveryButtons(record: ImportRecoveryRecord, decision: RecoveryDecision) {
    switch (decision.action) {
      case "use-receipt":
        return actionButton("receipt", "确认回执", () => finishImport(decision.saveId, true), true);
      case "retry-commit":
        return [
          actionButton("retry", "重试完成", () => void runAttempt("重试提交…", () => retryCommit(record)), true),
          actionButton("discard", "放弃", () => void discard(record)),
          actionButton("fresh", "另导入一份", () => startFresh(record)),
        ];
      case "need-file":
        return [
          actionButton("pick", "选择同一文件继续", () => fileInputRef.current?.click(), true),
          actionButton("discard", "放弃", () => void discard(record)),
          actionButton("fresh", "另导入一份", () => startFresh(record)),
        ];
      case "status-unknown":
      case "check":
        return [
          actionButton("check", "检查恢复", () => void handleCheckRecovery(record), true),
          actionButton("discard", "放弃", () => void discard(record)),
        ];
      default:
        return null;
    }
  }

  function pendingChoiceCard() {
    if (!pendingChoice) return null;

    if (pendingChoice.kind === "committed-new-file") {
      return (
        <section className="border border-[var(--color-gold)]/40 bg-[var(--color-gold)]/5 p-4">
          <h2 className="text-sm font-medium tracking-widest text-[var(--color-gold)]">上次导入已完成，所选文件不同</h2>
          <p className="mt-2 text-sm">
            上次导入其实已经完成（存档 {pendingChoice.saveId.slice(0, 8)}）。所选文件与它不是同一份，
            不会把旧批次当成这份文件。要另导入所选文件吗？
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            {actionButton("confirm-old", "仅确认旧导入", () => finishImport(pendingChoice.saveId, true), true)}
            {actionButton("import-new", "另导入这份", () => void importAsNewChoice(pendingChoice))}
          </div>
        </section>
      );
    }

    return (
      <section className="border border-[var(--color-cinnabar)]/50 bg-[var(--color-cinnabar)]/5 p-4">
        <h2 className="text-sm font-medium tracking-widest text-[var(--color-cinnabar)]">所选文件与上次导入不一致</h2>
        <p className="mt-2 text-sm">
          所选文件与上次未完成的导入不是同一份（文件名、大小或内容 hash 不同），不会悄悄续传。
          请选择：放弃旧导入，还是把它当成另导入一份？
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          {actionButton("discard-old", "放弃旧导入", () => void discard(pendingChoice.record), true)}
          {actionButton("import-new", "另导入这份", () => void importAsNewChoice(pendingChoice))}
        </div>
      </section>
    );
  }

  return (
    <div className="space-y-8">
      {error && <p className="border-l-2 border-[var(--color-cinnabar)] pl-3 text-sm text-[var(--color-cinnabar)]">{error}</p>}

      {recovery && (
        <section className="border border-[var(--color-gold)]/40 bg-[var(--color-gold)]/5 p-4">
          <h2 className="text-sm font-medium tracking-widest text-[var(--color-gold)]">上次导入未确认完成</h2>
          <p className="mt-2 text-xs text-[var(--color-ink-soft)]">
            文件：{recovery.record.fingerprint.name}（{recovery.record.totalChunks} 片） · 批次 {recovery.record.importId.slice(0, 8)}
          </p>
          <p className="mt-2 text-sm">{recoverySummary(recovery.record, recovery.decision)}</p>
          {recovery.decision && <div className="mt-3 flex flex-wrap gap-2">{recoveryButtons(recovery.record, recovery.decision)}</div>}
        </section>
      )}

      {pendingChoiceCard()}

      <section>
        <h2 className="text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">我的朝代</h2>
        {loading ? (
          <p className="mt-2 text-sm text-[var(--color-ink-soft)]">读取中…</p>
        ) : rows.length === 0 ? (
          <p className="mt-2 text-sm text-[var(--color-ink-soft)]">还没有朝代。</p>
        ) : (
          <ul className="mt-3 divide-y divide-[var(--color-gold)]/20 border-y border-[var(--color-gold)]/20">
            {rows.map((r) => (
              <li key={r.id} className="flex flex-wrap items-baseline justify-between gap-2 py-2.5">
                <Link href={`/court/${r.id}`} className="text-base hover:text-[var(--color-gold)]">
                  {r.name}
                </Link>
                <span className="flex items-center gap-2 text-xs text-[var(--color-ink-soft)]">
                  <span>{r.date ?? "新朝"} · 第 {r.turn ?? 0} 回合 · 版本 {r.version}</span>
                  <button
                    type="button"
                    onClick={() => void exportSave(r)}
                    disabled={transfer !== null}
                    className="border border-[var(--color-gold)]/40 px-2 py-0.5 text-xs hover:border-[var(--color-gold)] disabled:opacity-40"
                  >
                    导出
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h2 className="text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">新开一朝</h2>
        <div className="mt-3 flex flex-wrap gap-2">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="朝代名（如：嘉靖朝）"
            className="min-w-48 flex-1 border border-[var(--color-ink-soft)]/30 bg-[var(--color-paper)] px-3 py-1.5 text-sm outline-none focus:border-[var(--color-gold)]"
          />
          <button
            type="button"
            onClick={create}
            disabled={busy}
            className="border border-[var(--color-cinnabar)]/60 bg-[var(--color-cinnabar)]/90 px-4 py-1.5 text-sm text-[var(--color-paper)] disabled:opacity-40"
          >
            {busy ? "开创中…" : "开创"}
          </button>
        </div>
        <p className="mt-2 text-xs text-[var(--color-ink-soft)]">
          新局参数一律取引擎初值（advance=1、train_xun=6、mu_rent=0），平衡规则默认开。
        </p>
      </section>

      <section>
        <h2 className="text-sm font-medium tracking-widest text-[var(--color-ink-soft)]">导入存档</h2>
        <p className="mt-2 text-xs text-[var(--color-ink-soft)]">
          大档会按 1.5 MiB 分片上传；旧 world.json 与旧 archive-v1 仍兼容。导入成功后只产生一份存档。
          完成响应丢失或刷新后，可从「上次导入未确认完成」继续，不会重复建档。
        </p>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,application/json"
          disabled={transfer !== null}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.currentTarget.value = "";
            if (file) void onFileSelected(file);
          }}
          className="mt-3 block w-full max-w-md text-xs"
        />
        {transfer && <p className="mt-2 text-xs text-[var(--color-ink-soft)]">{transfer}…</p>}
        {message && <p className="mt-2 text-xs text-[var(--color-gold)]">{message}</p>}
      </section>
    </div>
  );
}
