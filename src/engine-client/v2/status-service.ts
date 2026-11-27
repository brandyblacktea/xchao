import type { Db } from "@/db";
import type { stateDeltaV2Session } from "@/db/schema";
import type { EngineManifest, ProvenanceVerifier } from "@/lib/versioning/schema";

import {
  assertReadOnlyStatusCapabilities,
  verifyReadOnlyStatusBinding,
} from "./binding";
import {
  createPersistedProvenanceVerifier,
  type ProvenanceKeyring,
  type VersionBindingProvenanceRow,
} from "./provenance";
import { createStateDeltaV2DeadlineBudget, remainingStateDeltaV2BudgetMs } from "./budget";
import { reassembleStateDeltaV2Body, type StateDeltaV2Chunk } from "./chunks";
import {
  decodeStateDeltaV2SealedPayload,
  encodeStateDeltaV2Manifest,
} from "./directory";
import {
  STATE_DELTA_V2_LIMITS,
  STATE_DELTA_V2_PROTOCOL,
  STATE_DELTA_V2_STATUS_CAPABILITY,
  STATE_DELTA_V2_UUID_RE,
  StateDeltaV2Error,
  assertHttpJsonBodyWithinLimit,
  assertStateDeltaV2Protocol,
  assertStateDeltaV2Uuid,
  sha256Hex,
  type StateDeltaV2Status,
} from "./protocol";
import {
  cleanExpiredStateDeltaV2Staging,
  completeReadOnlyStateDeltaV2Session,
  markStateDeltaV2AttemptFailed,
  prepareReadOnlyStatusSession,
  readStateDeltaV2InputPayload,
  readStateDeltaV2Session,
  retryAndClaimReadOnlyStatusSession,
  writeStateDeltaV2Chunk,
  writeStateDeltaV2FileManifest,
  type StateDeltaV2CleanupResult,
  type StateDeltaV2FileManifestEntry,
} from "./staging";

const ALLOWED_REQUEST_KEYS = new Set(["protocol", "saveId", "requestKey"]);

/** 受信调用方注入的当前用户上下文（浏览器最终入口须来自 apiUser()）。 */
export interface TrustedStatusActor {
  readonly userId: string;
}

/** 外层请求契约：只允许协议标识、存档标识与请求幂等键，命令固定为 status。 */
export interface ReadOnlyStatusRequest {
  protocol: typeof STATE_DELTA_V2_PROTOCOL;
  saveId: string;
  requestKey: string;
}

export interface ReadOnlyStatusTransportChunk {
  index: number;
  byteLength: number;
  sha256: string;
  body: Buffer;
}

export interface ReadOnlyStatusTransportInput {
  sessionId: string;
  userId: string;
  saveId: string;
  generation: number;
  artifactId: string;
  artifactDir: string;
  sealedVersion: string;
  inputManifest: readonly StateDeltaV2FileManifestEntry[];
  inputManifestSha256: string;
  inputChunks: readonly ReadOnlyStatusTransportChunk[];
  deadlineMonotonicMs: number;
  monotonicNow: () => number;
}

export interface ReadOnlyStatusTransportOutput {
  exitCode: number;
  stdoutBytes: Buffer;
  stderrBytes: Buffer;
  outputManifest: readonly StateDeltaV2FileManifestEntry[];
  outputChunks: readonly ReadOnlyStatusTransportChunk[];
  /** 可选诊断：单次传输实际收发的每条未压缩 HTTP JSON 字节数。 */
  httpJsonBodyBytes?: readonly number[];
}

/** 宿主执行传输接口：第一期仅从本机测试入口显式注入，不提供生产默认宿主。 */
export interface ReadOnlyStatusHostTransport {
  readonly hostCapabilities: readonly string[];
  executeReadOnlyStatus(input: ReadOnlyStatusTransportInput): Promise<ReadOnlyStatusTransportOutput>;
}

export interface ReadOnlyStatusProof {
  inputManifestSha256: string;
  fullDirectorySha256: string;
  outputManifestSha256: string;
  outputSha256: string;
  bindingSha256: string;
}

export interface ReadOnlyStatusResult {
  protocol: typeof STATE_DELTA_V2_PROTOCOL;
  capability: typeof STATE_DELTA_V2_STATUS_CAPABILITY;
  sessionId: string;
  status: "completed";
  generation: number;
  sealedVersion: string;
  artifactId: string;
  replayed: boolean;
  stdout: string;
  proof: ReadOnlyStatusProof;
  expiresAt: string;
}

export interface ReadOnlyStatusSessionView {
  protocol: typeof STATE_DELTA_V2_PROTOCOL;
  sessionId: string;
  status: StateDeltaV2Status;
  generation: number;
  sealedVersion: string;
  artifactId: string;
  retryable: boolean;
  expiresAt: string;
  result: ReadOnlyStatusResult | null;
}

export type ReadOnlyStatusPhase = "claimed" | "staged" | "committed";

export interface ReadOnlyStatusServiceOptions {
  db: Db;
  /** 本机测试适配器必须显式注入；缺省时不连任何宿主，并按缺宿主能力拒绝。 */
  transport?: ReadOnlyStatusHostTransport;
  /** 制品侧显式能力表（artifactId -> 能力列表）；缺省为空，不改写 engine_manifest.json。 */
  artifactCapabilities?: Readonly<Record<string, readonly string[]>>;
  manifest?: EngineManifest;
  rootDir?: string;
  provenanceKeyring?: ProvenanceKeyring | null;
  provenanceVerifier?: ProvenanceVerifier;
  /** 候选端到端单调预算覆盖（仅允许收紧，不可超过 40/55/60s 冻结上限）。 */
  budgetLimits?: { candidateMs?: number; serviceMs?: number; platformMs?: number };
  clockNow?: () => Date;
  monotonicNow?: () => number;
  /** 测试专用阶段钩子（如验证不持锁、注入提交前变更或提交后丢响应）。 */
  onPhase?: (
    phase: ReadOnlyStatusPhase,
    info: { sessionId: string; generation: number; saveId: string },
  ) => Promise<void> | void;
}

function assertTrustedActor(actor: TrustedStatusActor | null | undefined): string {
  if (!actor || typeof actor !== "object" || typeof actor.userId !== "string") {
    throw new StateDeltaV2Error("UNAUTHORIZED", "缺少受信用户身份，拒绝执行只读 status");
  }
  const userId = actor.userId.trim();
  if (!STATE_DELTA_V2_UUID_RE.test(userId)) {
    throw new StateDeltaV2Error("UNAUTHORIZED", "受信用户标识无效");
  }
  return userId;
}

/** 严格解析外层请求：拒绝未知协议、多余控制字段（如命令/目录/用户/宿主）及非法 UUID。 */
export function parseReadOnlyStatusRequest(raw: unknown): ReadOnlyStatusRequest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "请求体必须是 JSON 对象");
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_REQUEST_KEYS.has(key)) {
      throw new StateDeltaV2Error(
        "INVALID_REQUEST",
        `只读 status 外层请求拒绝未允许字段：${key}`,
      );
    }
  }
  assertStateDeltaV2Protocol(record.protocol);
  assertStateDeltaV2Uuid(record.saveId, "saveId");
  assertStateDeltaV2Uuid(record.requestKey, "requestKey");
  return {
    protocol: record.protocol,
    saveId: record.saveId,
    requestKey: record.requestKey,
  };
}

function decodeStrictUtf8(bytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new StateDeltaV2Error("ENGINE_FAILED", "宿主 stdout 不是合法的严格 UTF-8 字节流");
  }
}

function isProcessLossSimulation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "simulateProcessLoss" in error &&
    (error as { simulateProcessLoss?: unknown }).simulateProcessLoss === true
  );
}

function isRetryableAttemptFailure(error: unknown): boolean {
  if (error instanceof StateDeltaV2Error) {
    return error.code === "ENGINE_FAILED" || error.code === "ATTEMPT_DEADLINE";
  }
  return true;
}

function extractBindingSha256(session: typeof stateDeltaV2Session.$inferSelect): string {
  const meta = session.metadata;
  if (meta && typeof meta === "object" && !Array.isArray(meta)) {
    const val = (meta as Record<string, unknown>).bindingSha256;
    if (typeof val === "string" && /^[a-f0-9]{64}$/.test(val)) return val;
  }
  return "";
}

function buildResultFromCompletedSession(
  session: typeof stateDeltaV2Session.$inferSelect,
  replayed: boolean,
): ReadOnlyStatusResult {
  const summary = session.resultSummary;
  if (!summary || typeof summary !== "object" || Array.isArray(summary)) {
    throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "已完成会话缺少有效的持久化结果摘要");
  }
  const rec = summary as Record<string, unknown>;
  if (
    rec.protocol !== STATE_DELTA_V2_PROTOCOL ||
    rec.capability !== STATE_DELTA_V2_STATUS_CAPABILITY ||
    typeof rec.stdout !== "string" ||
    typeof rec.outputManifestSha256 !== "string" ||
    typeof rec.outputSha256 !== "string"
  ) {
    throw new StateDeltaV2Error("SESSION_STATE_CONFLICT", "已完成会话的结果摘要结构损坏");
  }
  const result: ReadOnlyStatusResult = {
    protocol: STATE_DELTA_V2_PROTOCOL,
    capability: STATE_DELTA_V2_STATUS_CAPABILITY,
    sessionId: session.id,
    status: "completed",
    generation: session.generation,
    sealedVersion: session.sealedVersion,
    artifactId: session.artifactId,
    replayed,
    stdout: rec.stdout,
    proof: {
      inputManifestSha256: session.inputManifestSha256,
      fullDirectorySha256: session.fullDirectorySha256,
      outputManifestSha256: rec.outputManifestSha256,
      outputSha256: rec.outputSha256,
      bindingSha256: extractBindingSha256(session),
    },
    expiresAt: session.expiresAt.toISOString(),
  };
  assertHttpJsonBodyWithinLimit(result);
  return result;
}

/**
 * state_delta_v2 网页侧只读 status 服务编排器。
 *
 * - 每个实例无进程内权威状态；全部执行权、封存输入、代次与结果均持久化在 PostgreSQL；
 * - 业务事务严格短事务并遵守 quota → save → session 锁顺序，绝不跨宿主或网络等待；
 * - 缺失宿主/制品任一能力、缺失/无效版本绑定或跨租户访问均在执行前拒绝，永不回落 V1。
 */
export class ReadOnlyStatusService {
  private readonly db: Db;
  private readonly transport?: ReadOnlyStatusHostTransport;
  private readonly artifactCapabilities?: Readonly<Record<string, readonly string[]>>;
  private readonly manifest?: EngineManifest;
  private readonly rootDir?: string;
  private readonly provenanceKeyring?: ProvenanceKeyring | null;
  private readonly provenanceVerifier?: ProvenanceVerifier;
  private readonly budgetLimits?: { candidateMs?: number; serviceMs?: number; platformMs?: number };
  private readonly clockNow: () => Date;
  private readonly monotonicNow: () => number;
  private readonly onPhase?: ReadOnlyStatusServiceOptions["onPhase"];

  constructor(options: ReadOnlyStatusServiceOptions) {
    this.db = options.db;
    this.transport = options.transport;
    this.artifactCapabilities = options.artifactCapabilities;
    this.manifest = options.manifest;
    this.rootDir = options.rootDir;
    this.provenanceKeyring = options.provenanceKeyring;
    this.provenanceVerifier = options.provenanceVerifier;
    this.budgetLimits = options.budgetLimits;
    this.clockNow = options.clockNow ?? (() => new Date());
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.onPhase = options.onPhase;
  }

  private resolveProvenanceVerifierForLock(ctx: {
    bindingBytes: Buffer | null;
    provenanceRow: VersionBindingProvenanceRow | null;
  }): ProvenanceVerifier | undefined {
    if (this.provenanceKeyring !== undefined) {
      if (!ctx.bindingBytes) return undefined;
      const persisted = createPersistedProvenanceVerifier(
        this.provenanceKeyring,
        ctx.provenanceRow,
        ctx.bindingBytes,
      );
      if (this.provenanceVerifier) {
        const external = this.provenanceVerifier;
        return (record, verifyCtx) =>
          persisted(record, verifyCtx) === true && external(record, verifyCtx) === true;
      }
      return persisted;
    }
    return this.provenanceVerifier;
  }

  private resolveAttemptDeadline(runtimeOptions?: { deadlineMonotonicMs?: number }): number {
    const budget = createStateDeltaV2DeadlineBudget(this.monotonicNow(), this.budgetLimits);
    if (runtimeOptions?.deadlineMonotonicMs === undefined) {
      return budget.deadlineMonotonicMs;
    }
    const tightened = Math.min(budget.deadlineMonotonicMs, runtimeOptions.deadlineMonotonicMs);
    if (tightened <= this.monotonicNow()) {
      throw new StateDeltaV2Error("ATTEMPT_DEADLINE", "单次只读 status 已超过单调总预算");
    }
    return tightened;
  }

  /** 执行或幂等重放一次只读 status。 */
  async executeReadOnlyStatus(
    actor: TrustedStatusActor | null | undefined,
    rawRequest: unknown,
    runtimeOptions?: { deadlineMonotonicMs?: number },
  ): Promise<ReadOnlyStatusResult> {
    const userId = assertTrustedActor(actor);
    const req = parseReadOnlyStatusRequest(rawRequest);
    const deadlineMonotonicMs = this.resolveAttemptDeadline(runtimeOptions);

    const prepared = await prepareReadOnlyStatusSession(this.db, {
      userId,
      saveId: req.saveId,
      requestKey: req.requestKey,
      claimImmediately: true,
      monotonicDeadlineMs: deadlineMonotonicMs,
      monotonicNow: this.monotonicNow,
      clockNow: this.clockNow,
      verifyBindingAndCapabilities: ({ saveId, userId: ownerId, saveVersion, bindingBytes, provenanceRow }) => {
        const verified = verifyReadOnlyStatusBinding({
          saveId,
          userId: ownerId,
          saveVersion,
          bindingBytes,
          manifest: this.manifest,
          rootDir: this.rootDir,
          provenanceVerifier: this.resolveProvenanceVerifierForLock({ bindingBytes, provenanceRow }),
        });
        assertReadOnlyStatusCapabilities({
          artifactId: verified.artifact.artifactId,
          hostCapabilities: this.transport?.hostCapabilities,
          artifactCapabilities: this.artifactCapabilities,
        });
        return {
          artifactId: verified.artifact.artifactId,
          artifactDir: verified.artifactDir,
          bindingSha256: verified.bindingSha256,
        };
      },
    });

    if (prepared.session.status === "completed") {
      if (prepared.session.expiresAt <= this.clockNow()) {
        throw new StateDeltaV2Error("SESSION_EXPIRED", "暂存会话已过期");
      }
      return buildResultFromCompletedSession(prepared.session, true);
    }

    if (!prepared.claimed) {
      // 同键并发失败方、或已发出请求失去进程后遗留的 running/staged/failed/conflict 均不得擅自重跑宿主。
      throw new StateDeltaV2Error(
        "SESSION_STATE_CONFLICT",
        `会话当前状态为 ${prepared.session.status}（generation=${prepared.session.generation}），不重复启动宿主`,
      );
    }

    return this.runClaimedAttempt({
      userId,
      session: prepared.session,
      artifactDir: prepared.artifactDir,
      expectedBindingSha256: prepared.bindingSha256,
      deadlineMonotonicMs,
    });
  }

  /** 按当前用户查询会话状态与已完成结果（支持跨实例重启读取）。 */
  async getStatusSession(
    actor: TrustedStatusActor | null | undefined,
    sessionId: string,
    runtimeOptions?: { deadlineMonotonicMs?: number },
  ): Promise<ReadOnlyStatusSessionView> {
    const userId = assertTrustedActor(actor);
    assertStateDeltaV2Uuid(sessionId, "sessionId");
    const deadlineMonotonicMs = this.resolveAttemptDeadline(runtimeOptions);
    const session = await readStateDeltaV2Session(this.db, {
      userId,
      sessionId,
      clockNow: this.clockNow,
      monotonicDeadlineMs: deadlineMonotonicMs,
      monotonicNow: this.monotonicNow,
    });
    if (session.expiresAt <= this.clockNow()) {
      throw new StateDeltaV2Error("SESSION_EXPIRED", "暂存会话已过期");
    }
    const status = session.status as StateDeltaV2Status;
    return {
      protocol: STATE_DELTA_V2_PROTOCOL,
      sessionId: session.id,
      status,
      generation: session.generation,
      sealedVersion: session.sealedVersion,
      artifactId: session.artifactId,
      retryable: session.retryable,
      expiresAt: session.expiresAt.toISOString(),
      result: status === "completed" ? buildResultFromCompletedSession(session, true) : null,
    };
  }

  /**
   * 对可重试失败的会话显式换代（最多 2 次尝试）。
   * R2：在同一短事务（quota → save FOR UPDATE → session FOR UPDATE）内先重查归属、当前版本、
   * 绑定原始字节、可信来源验证器与双侧能力，通过后才原子换代并认领新代次执行权。
   */
  async retryStatusSession(
    actor: TrustedStatusActor | null | undefined,
    input: { sessionId: string; expectedGeneration: number },
    runtimeOptions?: { deadlineMonotonicMs?: number },
  ): Promise<ReadOnlyStatusResult> {
    const userId = assertTrustedActor(actor);
    assertStateDeltaV2Uuid(input.sessionId, "sessionId");
    if (!Number.isInteger(input.expectedGeneration) || input.expectedGeneration < 1 || input.expectedGeneration > 2) {
      throw new StateDeltaV2Error("INVALID_REQUEST", "expectedGeneration 必须是合法代次");
    }

    const deadlineMonotonicMs = this.resolveAttemptDeadline(runtimeOptions);

    const claimed = await retryAndClaimReadOnlyStatusSession(this.db, {
      userId,
      sessionId: input.sessionId,
      expectedGeneration: input.expectedGeneration,
      clockNow: this.clockNow,
      monotonicDeadlineMs: deadlineMonotonicMs,
      monotonicNow: this.monotonicNow,
      verifyBindingAndCapabilities: ({ saveId, userId: ownerId, saveVersion, bindingBytes, provenanceRow }) => {
        const verified = verifyReadOnlyStatusBinding({
          saveId,
          userId: ownerId,
          saveVersion,
          bindingBytes,
          manifest: this.manifest,
          rootDir: this.rootDir,
          provenanceVerifier: this.resolveProvenanceVerifierForLock({ bindingBytes, provenanceRow }),
        });
        assertReadOnlyStatusCapabilities({
          artifactId: verified.artifact.artifactId,
          hostCapabilities: this.transport?.hostCapabilities,
          artifactCapabilities: this.artifactCapabilities,
        });
        return {
          artifactId: verified.artifact.artifactId,
          artifactDir: verified.artifactDir,
          bindingSha256: verified.bindingSha256,
        };
      },
    });

    return this.runClaimedAttempt({
      userId,
      session: claimed.session,
      artifactDir: claimed.artifactDir,
      expectedBindingSha256: claimed.bindingSha256,
      deadlineMonotonicMs,
    });
  }

  /** 执行有界过期清理与墓碑回收。 */
  async cleanExpiredSessions(now?: Date): Promise<StateDeltaV2CleanupResult> {
    const budget = createStateDeltaV2DeadlineBudget(this.monotonicNow(), this.budgetLimits);
    return cleanExpiredStateDeltaV2Staging(this.db, {
      now: now ?? this.clockNow(),
      clockNow: this.clockNow,
      monotonicDeadlineMs: budget.deadlineMonotonicMs,
      monotonicNow: this.monotonicNow,
    });
  }

  private async runClaimedAttempt(ctx: {
    userId: string;
    session: typeof stateDeltaV2Session.$inferSelect;
    artifactDir: string;
    expectedBindingSha256: string;
    deadlineMonotonicMs: number;
  }): Promise<ReadOnlyStatusResult> {
    const { userId, session, artifactDir, expectedBindingSha256, deadlineMonotonicMs } = ctx;
    if (!this.transport) {
      throw new StateDeltaV2Error(
        "CAPABILITY_UNSUPPORTED",
        `未注入具备 ${STATE_DELTA_V2_STATUS_CAPABILITY} 能力的宿主传输适配器`,
      );
    }

    const assertBudget = () => {
      const remaining = remainingStateDeltaV2BudgetMs(
        { startedAtMonotonicMs: 0, deadlineMonotonicMs, budgetMs: STATE_DELTA_V2_LIMITS.candidateEndToEndMs },
        this.monotonicNow(),
      );
      if (remaining <= 0) {
        throw new StateDeltaV2Error("ATTEMPT_DEADLINE", "单次只读 status 超过单调总预算");
      }
    };

    let committed = false;
    try {
      if (this.onPhase) {
        await this.onPhase("claimed", {
          sessionId: session.id,
          generation: session.generation,
          saveId: session.saveId,
        });
      }
      assertBudget();

      // 1. 拉取持久化封存输入（不持 save 行锁，不跨宿主等待开启业务事务，受同一单调绝对截止约束）。
      const persistedInput = await readStateDeltaV2InputPayload(this.db, {
        userId,
        sessionId: session.id,
        clockNow: this.clockNow,
        monotonicDeadlineMs: deadlineMonotonicMs,
        monotonicNow: this.monotonicNow,
      });
      const packedInputBytes = Buffer.concat(persistedInput.chunks.map((chunk) => chunk.body));
      const actualInputFiles = decodeStateDeltaV2SealedPayload(packedInputBytes);
      assertBudget();

      // 2. 通过显式注入的本机测试传输适配器在隔离宿主运行固定冻结 status。
      const hostOut = await this.transport.executeReadOnlyStatus({
        sessionId: session.id,
        userId,
        saveId: session.saveId,
        generation: session.generation,
        artifactId: session.artifactId,
        artifactDir,
        sealedVersion: session.sealedVersion,
        inputManifest: persistedInput.manifest,
        inputManifestSha256: session.inputManifestSha256,
        inputChunks: persistedInput.chunks,
        deadlineMonotonicMs,
        monotonicNow: this.monotonicNow,
      });
      assertBudget();

      // 3. 校验退出码、stderr、严格 UTF-8 stdout、输出分片、输出清单和零改写。
      if (hostOut.exitCode !== 0) {
        throw new StateDeltaV2Error(
          "ENGINE_FAILED",
          `冻结宿主 status 返回非零退出码：${hostOut.exitCode}`,
        );
      }
      if (hostOut.stderrBytes.byteLength > 0) {
        throw new StateDeltaV2Error(
          "ENGINE_FAILED",
          `冻结宿主 status 产生非空 stderr（${hostOut.stderrBytes.byteLength} 字节）`,
        );
      }
      const statusStdout = decodeStrictUtf8(hostOut.stdoutBytes);

      const expectedOutputBytes = hostOut.outputChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
      const outputChunksForReassemble: StateDeltaV2Chunk[] = hostOut.outputChunks.map((chunk) => ({
        index: chunk.index,
        rawLength: chunk.byteLength,
        sha256: chunk.sha256,
        data: chunk.body,
      }));
      const rawOutputForSha = Buffer.concat(
        [...hostOut.outputChunks].sort((a, b) => a.index - b.index).map((chunk) => chunk.body),
      );
      const packedOutputBytes = reassembleStateDeltaV2Body(outputChunksForReassemble, {
        byteLength: expectedOutputBytes,
        sha256: sha256Hex(rawOutputForSha),
      });
      const outputFiles = decodeStateDeltaV2SealedPayload(packedOutputBytes);

      // 核对输出清单与解包后的实际文件字节一致。
      const outputManifestEntries = [...hostOut.outputManifest].sort((a, b) =>
        Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)),
      );
      const actualOutputEntries = Object.keys(outputFiles)
        .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
        .map((relPath) => ({
          path: relPath,
          byteLength: outputFiles[relPath]!.byteLength,
          sha256: sha256Hex(outputFiles[relPath]!),
        }));
      if (
        sha256Hex(encodeStateDeltaV2Manifest(outputManifestEntries)) !==
        sha256Hex(encodeStateDeltaV2Manifest(actualOutputEntries))
      ) {
        throw new StateDeltaV2Error("SHA_MISMATCH", "宿主返回输出清单与分片解包字节不符");
      }

      // 核对只读不变量：不得新增、遗漏、删除或改写任何选中文件。
      const expectedPaths = persistedInput.manifest.map((entry) => entry.path);
      const outputPaths = actualOutputEntries.map((entry) => entry.path);
      if (
        outputPaths.length !== expectedPaths.length ||
        outputPaths.some((p, idx) => p !== expectedPaths[idx])
      ) {
        throw new StateDeltaV2Error(
          "READ_ONLY_VIOLATION",
          "只读 status 宿主工作区出现文件新增、遗漏或删除",
        );
      }
      for (const entry of persistedInput.manifest) {
        const before = actualInputFiles[entry.path];
        const after = outputFiles[entry.path];
        if (!before || !after || after.byteLength !== before.byteLength || !after.equals(before)) {
          throw new StateDeltaV2Error(
            "READ_ONLY_VIOLATION",
            `只读 status 宿主改写了选中文件字节：${entry.path}`,
          );
        }
      }

      // 4. 分片与清单逐项落暂存表（短事务，受单调截止与绝对 TTL 约束）。
      for (const chunk of hostOut.outputChunks) {
        assertBudget();
        await writeStateDeltaV2Chunk(this.db, {
          userId,
          sessionId: session.id,
          generation: session.generation,
          direction: "output",
          index: chunk.index,
          body: chunk.body,
          sha256: chunk.sha256,
          monotonicDeadlineMs: deadlineMonotonicMs,
          monotonicNow: this.monotonicNow,
          clockNow: this.clockNow,
        });
      }
      assertBudget();
      await writeStateDeltaV2FileManifest(this.db, {
        userId,
        sessionId: session.id,
        generation: session.generation,
        direction: "output",
        entries: actualOutputEntries,
        clockNow: this.clockNow,
        monotonicDeadlineMs: deadlineMonotonicMs,
        monotonicNow: this.monotonicNow,
      });

      if (this.onPhase) {
        await this.onPhase("staged", {
          sessionId: session.id,
          generation: session.generation,
          saveId: session.saveId,
        });
      }
      assertBudget();

      // 5. finalize 短事务（quota → save FOR UPDATE → session FOR UPDATE）：
      //    锁内重查归属、当前版本、绑定原始字节、绑定有效性与双侧能力，以及完整目录/输入/输出字节。
      const completed = await completeReadOnlyStateDeltaV2Session(this.db, {
        userId,
        sessionId: session.id,
        expectedGeneration: session.generation,
        statusStdout,
        actualInputFiles,
        outputFiles,
        monotonicDeadlineMs: deadlineMonotonicMs,
        monotonicNow: this.monotonicNow,
        clockNow: this.clockNow,
        verifyBindingInLock: ({ saveId, userId: ownerId, saveVersion, bindingBytes, provenanceRow }) => {
          if (!bindingBytes || sha256Hex(bindingBytes) !== expectedBindingSha256) {
            return {
              ok: false,
              code: "SESSION_STATE_CONFLICT",
              reason: "finalize 锁内检测到 system/version_binding.json 字节已变化",
            };
          }
          try {
            const verified = verifyReadOnlyStatusBinding({
              saveId,
              userId: ownerId,
              saveVersion,
              bindingBytes,
              manifest: this.manifest,
              rootDir: this.rootDir,
              provenanceVerifier: this.resolveProvenanceVerifierForLock({ bindingBytes, provenanceRow }),
            });
            if (verified.artifact.artifactId !== session.artifactId) {
              return {
                ok: false,
                code: "SESSION_STATE_CONFLICT",
                reason: "finalize 锁内检测到绑定制品标识与会话封存不一致",
              };
            }
            assertReadOnlyStatusCapabilities({
              artifactId: verified.artifact.artifactId,
              hostCapabilities: this.transport?.hostCapabilities,
              artifactCapabilities: this.artifactCapabilities,
            });
            return { ok: true };
          } catch (err) {
            if (
              err instanceof StateDeltaV2Error &&
              (err.code === "INVALID_BINDING" || err.code === "CAPABILITY_UNSUPPORTED")
            ) {
              return { ok: false, code: err.code, reason: err.message };
            }
            return {
              ok: false,
              code: "SESSION_STATE_CONFLICT",
              reason: err instanceof Error ? err.message : "finalize 绑定复查失败",
            };
          }
        },
      });

      committed = true;
      const result = buildResultFromCompletedSession(completed, false);
      if (this.onPhase) {
        await this.onPhase("committed", {
          sessionId: completed.id,
          generation: completed.generation,
          saveId: completed.saveId,
        });
      }
      return result;
    } catch (error) {
      // R4：模拟进程崩溃或绝对单调预算已耗尽时不再追加 PG 等待；预算尚余时失败标记同样服从同一绝对截止。
      if (
        !committed &&
        !isProcessLossSimulation(error) &&
        deadlineMonotonicMs - this.monotonicNow() > 0
      ) {
        try {
          await markStateDeltaV2AttemptFailed(this.db, {
            userId,
            sessionId: session.id,
            generation: session.generation,
            retryable: isRetryableAttemptFailure(error),
            clockNow: this.clockNow,
            monotonicDeadlineMs: deadlineMonotonicMs,
            monotonicNow: this.monotonicNow,
          });
        } catch {
          // 若会话已提交 completed / conflict 或已超截止/过期/换代，忽略失败标记异常，保留原始错误。
        }
      }
      throw error;
    }
  }
}

export function createReadOnlyStatusService(
  options: ReadOnlyStatusServiceOptions,
): ReadOnlyStatusService {
  return new ReadOnlyStatusService(options);
}
