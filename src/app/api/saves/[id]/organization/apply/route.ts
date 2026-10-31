import { fetchEngineMeta } from "@/ai/meta";
import { appendEventLogTx } from "@/ai/edict";
import { getDb } from "@/db";
import { dirToPayload, listDirEntries, loadFiles, payloadToDir, writeDirDelta } from "@/engine-client/dir";
import { getSave } from "@/engine-client/saves";
import {
  IdempotencyConflict,
  IdempotencyPending,
  scopedIdempotencyKey,
  withIdempotencyTx,
} from "@/engine-client/run";
import { computeDirDelta, selectEnginePathsForTransport } from "@/engine-client/transport-delta";
import {
  resolveArtifactExecutionRef,
  type ExecutionEnvelope,
} from "@/engine-client/envelope";
import { ChangeRejected, VersionConflict, applyEnable } from "@/lib/org/changes/enable";
import { classifyBatch, CONTEXT_DEPENDENT_OPS, type ChangeOp } from "@/lib/org/changes/classify";
import {
  ChangeError,
  applyChanges,
  orderAuthorityOps,
  orderAuthorityTweaks,
  snapshotAuthority,
  writeAuthorityField,
  type Verdict,
} from "@/lib/org/changes/apply";
import {
  applyRequestSchema,
  ChangeValidationError,
  parseOrThrow,
  validateChangeOps,
} from "@/lib/org/changes/validate";
import { deriveAuthoritySeed } from "@/lib/org/changes/authority-seed";
import { commitNoAdvance, settleFormal } from "@/lib/org/changes/settle";
import { planHandover } from "@/lib/org/changes/plan";
import { orgAnchor } from "@/lib/org/changes/anchor";
import { buildReceipt } from "@/lib/org/changes/receipt";
import { replayVerdict } from "@/lib/org/changes/replay-guard";
import {
  changedBackupPaths,
  deleteBackupLinks,
  recordAction,
  recordBackupLinks,
  removedBackupPaths,
} from "@/lib/org/changes/undo-ledger";
import { worldDigest } from "@/lib/org/changes/receipt";
import { transferTasks, vacateTasks, type ActiveItemRow } from "@/lib/org/changes/handover";
import { projectToLegacyRoster } from "@/lib/org/projection";
import { readOrgExt } from "@/lib/org/schema";
import { save as saveTable } from "@/db/schema";
import { and, eq, sql } from "drizzle-orm";
import { apiUser, fail, idempotencyKey, ok, payloadFingerprint } from "@/lib/api";
import { failFromError } from "@/lib/api-error";
import {
  assertReadOnlyVersionGate,
  makeReadOnlyVersionGateResponse,
  ReadOnlyVersionGateError,
} from "@/lib/versioning/gate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/saves/:id/organization/apply —— 正式应用方案（P1b-2 工单 §4、§5、§8）。
 *
 * 顺序照工单 §5：
 * **归属与版本校验 → 差异/职权与交接校验 → 既有规则判定 → 保存组织扩展/兼容投影/起居注/快照**。
 *
 * 关键纪律：
 * - `expectedSaveVersion` 与 `expectedOrgRevision` **都**校验（工单 §8）；
 * - 分类要**带组织现状**：兼任 vs 新任、减兼 vs 去职，只有看了现状才分得清；
 * - 整个写入在**一个事务**里，失败不留半份（工单 §8 末条）；
 * - `Idempotency-Key` 同键同载荷返回原结果（含封驳结果），同键异载荷拒绝。
 *
 * 客户端只提交**结构化方案**，不提交骰点、不提交「已批准」。判定一律在服务端重做。
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  const key = idempotencyKey(request);
  if (!key) return fail(2, "写接口必须带 Idempotency-Key", 400);

  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    return fail(2, "请求体不是合法 JSON", 400);
  }
  let body: { ops: ChangeOp[]; expectedSaveVersion: number; expectedOrgRevision: number | null; actor?: string };
  try {
    // 顶层也 strict：`seed`、`verdict`、`dice`、`approved` 等结果控制字段一律拒绝。
    body = parseOrThrow(applyRequestSchema, parsed);
  } catch (err) {
    if (err instanceof ChangeValidationError) return fail(2, err.message, 400);
    throw err;
  }
  const expectedOrgRevision = body.expectedOrgRevision;
  const ops: ChangeOp[] = body.ops;

  // 两条互斥路径：
  // ① 首次技术启用（只保全旧语义）
  // ② 受控变更（兼任/调职/改名/撤编/职权变更），含判定项时接 Python
  const enableOps = ops.filter((o) => o.op === "enable-org-ext");
  const others = ops.filter((o) => o.op !== "enable-org-ext");
  if (enableOps.length > 0 && others.length > 0) {
    return fail(4, "「首次技术启用」不能与其他变更同批——启用只保全旧语义，新增变更须另列差异", 400);
  }
  if (enableOps.length > 1) return fail(2, "同批只能有一次启用", 400);

  // 不进事务就能判掉的「未定规则」项：这类 op 的分类与组织现状无关
  // （`assign`/`unassign` 例外——它们要读现状才知道是兼任还是任免）。
  // 在这里先回 400，避免为一个注定不能执行的方案去开事务、取锁。
  const blockedEarly = classifyBatch(ops).ops.filter(
    (c) => c.cls === "structural-undefined" && !CONTEXT_DEPENDENT_OPS.has(c.op.op),
  );
  if (blockedEarly.length > 0) {
    return fail(
      3,
      `含尚无明确规则的操作（${blockedEarly.map((c) => c.op.op).join("、")}），只能保存草稿`,
      400,
    );
  }

  try {
    // 同键同载荷返回原结果；同键**异载荷**拒绝（工单 §8），不拿旧结果冒充新方案。
    const fingerprint = payloadFingerprint({
      saveId: id,
      domain: "apply",
      ops,
      expectedSaveVersion: body.expectedSaveVersion,
      expectedOrgRevision,
      actor: body.actor ?? null,
    });
    // 幂等记录与业务写入同一个事务：崩溃则一起回滚，不留下 pending/半次执行。
    const { replayed, value } = await getDb().transaction(async (tx) => withIdempotencyTx(
      tx,
      scopedIdempotencyKey("apply", auth.user.id, id, key),
      auth.user.id,
      async () => {
        // 行锁 + 版本校验（与 runInSave 同口径）
        const [current] = await tx
          .select()
          .from(saveTable)
          .where(and(eq(saveTable.id, id), eq(saveTable.userId, auth.user.id)))
          .for("update")
          .limit(1);
        if (!current) throw new ChangeRejected("存档不存在");

        const existingEntries = await listDirEntries(tx, id);
        const { pathsToLoad, pathsToSend, latestBackup } = selectEnginePathsForTransport(existingEntries, {
          kind: "apply",
        });
        const files = await loadFiles(tx, id, pathsToLoad);
        assertReadOnlyVersionGate(files);
        const artifactRef = resolveArtifactExecutionRef(current, files);
        const scopedKey = scopedIdempotencyKey("apply", auth.user.id, id, key);
        const envelope: ExecutionEnvelope<{ type: "org-apply"; ops: ChangeOp[] }> = {
          envelopeVersion: "t04-v1",
          source: "ui-org-apply",
          domain: "apply",
          userId: auth.user.id,
          userRole: auth.user.role,
          saveId: id,
          actor: {
            kind: "official",
            engineName: typeof body.actor === "string" ? body.actor : "沈清漪",
            characterId: null,
            appointmentId: null,
            positionId: null,
          },
          action: {
            type: "org-apply",
            ops,
          },
          expectedSaveVersion: typeof body.expectedSaveVersion === "number" ? body.expectedSaveVersion : null,
          expectedOrgRevision: typeof expectedOrgRevision === "number" ? expectedOrgRevision : null,
          artifactRef,
          rawIdempotencyKey: key,
          scopedKey,
          payloadFingerprint: fingerprint,
        };

        const rawWorld = files["world.json"];
        if (!rawWorld) throw new ChangeRejected("该存档还没有 world.json");
        const world = JSON.parse(rawWorld.toString("utf8")) as Record<string, any>;
        const payloadFiles = dirToPayload(Object.fromEntries(pathsToSend.map((p) => [p, files[p]!])));
        /**
         * 动作开始前的世界（回执证据要用）。
         *
         * **必须深拷贝**：下面的微调分支会 `writeAuthorityField(world, …)` 就地改
         * `auto.cfg/route`。若 `worldBefore` 只是同一引用，`buildReceipt` 取到的
         * 「之前」其实是「之后」——`preDigest === postDigest`，于是任何一次正常回放
         * 都会被判成「世界正好退回动作之前」，把有效回执误报成已撤销。
         *
         * 摘要取整份 world（不裁剪）：`undo` 的语义就是整份换回去，
         * 所以「字节上等于动作之前」才是最忠实的判据。
         */
        const worldBefore = JSON.parse(JSON.stringify(world)) as Record<string, any>;
        const turnBefore = Number(world["turn"] ?? 0);

        const meta = await fetchEngineMeta();
        const facets = new Map<string, string>(Object.entries(meta.rosterFacs ?? {}));
        for (const r of (world["roster"] as { name: string; fac?: string }[] | undefined) ?? []) {
          if (r.fac) facets.set(r.name, r.fac);
        }

        // ── 路径 ①：首次技术启用 ──
        if (enableOps.length > 0) {
          validateChangeOps(ops, { ext: null, world, meta, turn: Number(world["turn"] ?? 0) });
          const applied = applyEnable(
            world,
            id,
            current.version,
            body.expectedSaveVersion,
            expectedOrgRevision,
            (n) => facets.get(n),
            meta.rosterDefaults,
          );

          const nextWorld = {
            ...world,
            org_ext: applied.ext,
            roster: applied.roster.roster.map((r) => ({
              name: r.name,
              post: r.post,
              fac: r.fac,
              org: r.org,
              fen: r.fen,
              since: r.since,
              by: r.by,
            })),
          };
          const logLine = orgLogLine(
            Number(world["turn"] ?? 0),
            String(world["date"] ?? ""),
            `组织扩展启用（${applied.ext.characters.length}人/${applied.ext.positions.length}岗）`,
            null,
          );
          // 技术启用不推进，但要留恢复点与起居注。
          const committed = await commitNoAdvance({
            files: payloadFiles,
            world: nextWorld,
            logLine,
            artifactId: envelope.artifactRef.artifactId,
            pythonTreeDigest: envelope.artifactRef.pythonTreeDigest,
          });
          if (committed.code !== 0) throw new ChangeError(committed.stderr || "启用落库失败", committed.code);
          if (!committed.files) throw new ChangeError("启用结算没有返回目录");
          const returnedFiles = payloadToDir(committed.files);
          const postWorld = committed.world ?? nextWorld;
          returnedFiles["world.json"] = Buffer.from(JSON.stringify(postWorld, null, 1), "utf8");

          const delta = computeDirDelta({
            existingEntries,
            sentPaths: pathsToSend,
            returnedFiles,
            isUndo: false,
            latestBackup,
          });
          await writeDirDelta(tx, id, delta);
          const eventLogSeq = await appendEventLogTx(tx, {
            saveId: id,
            line: committed.logLine ?? logLine,
            res: null,
            kind: "行政",
            turn: Number(world["turn"] ?? 0),
            actor: body.actor ?? null,
            edictText: undefined,
          });
          await tx
            .update(saveTable)
            .set({ version: sql`${saveTable.version} + 1`, lastKind: "admin", updatedAt: sql`now()` })
            .where(and(eq(saveTable.id, id), eq(saveTable.userId, auth.user.id)));

          // 审阅 A-2：回执给了 ledgerVersion，就必须有对应持久台账；
          // 同时把本批新生成的备份绑定到这次落库，供 undo 精确反查恢复来源。
          const createdBackups = changedBackupPaths(existingEntries, delta);
          const removedBackups = removedBackupPaths(existingEntries, delta);
          await recordAction(tx, auth.user.id, {
            saveId: id,
            versionAfter: current.version + 1,
            actionKind: "apply-enable",
            idempotencyKey: null,
            preDigest: worldDigest(worldBefore),
            postDigest: worldDigest(postWorld),
            turnBefore,
            turnAfter: Number(world["turn"] ?? 0),
            backupPaths: createdBackups,
            eventLogSeq,
            eventLogSeqs: eventLogSeq != null ? [eventLogSeq] : [],
            artifactId: envelope.artifactRef.artifactId,
          });
          await recordBackupLinks(tx, auth.user.id, id, current.version + 1, createdBackups, "apply-enable");
          await deleteBackupLinks(tx, id, removedBackups);

          return {
            code: 0,
            kind: "enable",
            enabled: true,
            orgRevision: applied.ext.revision,
            version: current.version + 1,
            turn: Number(world["turn"] ?? 0),
            characters: applied.ext.characters.length,
            positions: applied.ext.positions.length,
            units: applied.ext.units.length,
            appointments: applied.ext.appointments.length,
            classification: applied.classification.counts,
            logLine,
            /** R4：撤销后回放要能判断「原来的组织状态是否还在」 */
            org_anchor: orgAnchor(nextWorld),
            /** 世界状态证据：判据不靠 save.version，也不只靠组织摘要（复验 B2/B3） */
            receipt: buildReceipt({
              worldBefore,
              worldAfter: committed.world ?? nextWorld,
              turnBefore,
              turnAfter: Number(world["turn"] ?? 0),
            }),
            /** 台账主键里的版本号：回放靠它查「这一笔是否已被撤销」（审阅 A-1） */
            ledgerVersion: current.version + 1,
          };
        }

        // ── 路径 ②：受控变更 ──
        const ext = readOrgExt(world);
        if (!ext) throw new ChangeRejected("该存档尚未启用组织扩展，请先执行首次技术启用");
        const turn = Number(world["turn"] ?? 0);
        const active = (world["active"] as ActiveItemRow[] | undefined) ?? [];
        // 核对与正式应用同一套校验：值/范围/引用/在任，任何一项不成立都零副作用拒绝。
        validateChangeOps(ops, { ext, world, meta, turn });
        // 双版本校验（工单 §8）：save 版本 + org revision
        if ((ext.revision ?? null) !== expectedOrgRevision) {
          throw new VersionConflict(
            `组织版本已变（当前 ${ext.revision}，方案基于 ${expectedOrgRevision}），请重新核对`,
          );
        }
        if (current.version !== body.expectedSaveVersion) {
          throw new VersionConflict(
            `存档版本已变（当前 ${current.version}，方案基于 ${body.expectedSaveVersion}），请重新核对`,
          );
        }

        // 带现状的分类：这是「兼任 vs 新任」「减兼 vs 去职」唯一的依据
        const batch = classifyBatch(ops, { ext, turn });
        if (batch.blocked) {
          const names = batch.ops.filter((c) => c.cls === "structural-undefined").map((c) => c.op.op);
          // 方案本身不可执行（含未定规则项）：和未知 op 一样按请求问题回 400，
          // 而不是「业务上被驳回」的 200——核对阶段就该拦住它。
          throw new BlockedPlan(`含尚无明确规则的操作（${names.join("、")}），只能保存草稿`);
        }
        const diceOps = batch.ops.filter((c) => c.dice);
        if (diceOps.length > 1) {
          throw new ChangeRejected("同批只能有一个需要判定的动作（一次动作一次判定），请拆成多份方案");
        }

        // 在办交接：谁会离开、事项交不交得掉（工单 §6）
        const plan = planHandover(ext, ops, active, turn);
        if (plan.blockers.length > 0) throw new ChangeRejected(plan.blockers.join("；"));

        const actor = body.actor ?? "沈清漪";
        /** 判定种子：只由服务端按存档/回合/规范化动作派生（F08），客户端不能覆盖。 */
        const seed = deriveAuthoritySeed({ saveId: id, worldSeed: world["seed"], turn, ops });

        // ── 判定（有则一次，且只有一次） ──
        let verdict: Verdict | null = null;
        let verdictEffects: string[] = [];
        /** 变更前的 cfg/route，随结果一起返回，供撤销用 */
        let authorityBefore: { cfg: Record<string, unknown>; route: Record<string, unknown> } | null = null;
        let afterWorld: Record<string, any> = world;
        let settlementFiles: Record<string, string> | null = null;
        let settlementRes: Record<string, any> | null = null;
        let settlementKind: "人事" | "旨意" | null = null;
        let logLine: string | null = null;

        if (diceOps.length === 1) {
          const only = diceOps[0]!;
          // 同批的**微调**（不掷骰的 set-authority）必须跟着这一次判定一起写：
          // 判定只有一次，成行才生效、封驳一个都不写（审阅 R3）。
          // 顺序按 `orderAuthorityTweaks`：先建路由 lead，再改它的 co/lvl/up。
          const tweakOps = orderAuthorityTweaks(
            ops.filter(
              (o): o is Extract<ChangeOp, { op: "set-authority" }> =>
                o.op === "set-authority" && o !== only.op,
            ),
          );
          // 分管（roster.fen）的权威在任职，由 `applyChanges` 写进 `outcome.ext`；
          // 交给引擎结算会写到另一份 world 上（旧档兼容分支才需要，见 Python 侧）。
          const engineTweaks = tweakOps.filter((o) => o.field !== "roster.fen");
          const tweaks = engineTweaks.map((o) => ({ field: o.field, value: o.value }));
          if (tweaks.length > 0) authorityBefore = snapshotAuthority(world);

          if (only.cls === "authority-substantive" && only.op.op === "set-authority") {
            // 实质职权：完整结算由引擎 cmd_act 做（DC14、后果、推进、随机事件、日志、备份）
            const settled = await settleFormal({
              files: payloadFiles,
              kind: "authority",
              seed,
              actor,
              field: only.op.field,
              value: only.op.value,
              tweaks,
              artifactId: envelope.artifactRef.artifactId,
              pythonTreeDigest: envelope.artifactRef.pythonTreeDigest,
            });
            if (settled.code !== 0) throw new ChangeError(settled.stderr || "职权结算失败", settled.code);
            if (!settled.world || !settled.files) throw new ChangeError("职权结算没有返回目录");
            afterWorld = settled.world;
            settlementFiles = settled.files;
            settlementRes = settled.res ?? null;
            settlementKind = "旨意";
            logLine = settled.logLine ?? null;
          } else {
            // 任免（新任/去职）：接引擎 `do_renmian`，由 cmd_act 推进一旬并备份
            const target = renmianTarget(ext, only.op);
            if (!target) throw new ChangeRejected("找不到任免对象，无法判定");
            const settled = await settleFormal({
              files: payloadFiles,
              kind: "renmian",
              seed,
              actor,
              target: target.name,
              mode: target.mode,
              tweaks,
              artifactId: envelope.artifactRef.artifactId,
              pythonTreeDigest: envelope.artifactRef.pythonTreeDigest,
            });
            if (settled.code !== 0) throw new ChangeError(settled.stderr || "任免结算失败", settled.code);
            if (!settled.world || !settled.files) throw new ChangeError("任免结算没有返回目录");
            afterWorld = settled.world;
            settlementFiles = settled.files;
            settlementRes = settled.res ?? null;
            settlementKind = "人事";
            logLine = settled.logLine ?? null;
          }

          const j = settlementRes?.["判定"] as Record<string, any> | undefined;
          if (!j || typeof j["结果"] !== "string") throw new ChangeError("结算结果缺少判定");
          verdict = {
            结果: j["结果"] as Verdict["结果"],
            判定: j as Verdict["判定"],
            魏芷凝: settlementRes?.["魏芷凝"] as Verdict["魏芷凝"],
          };
          verdictEffects = (settlementRes?.["注"] as string[] | undefined) ?? [];
        } else {
          // 微调：不掷骰、不推进；改完再统一走 commit_no_advance 记快照与日志
          const tweaks = ops.filter((o) => o.op === "set-authority");
          if (tweaks.length > 0) authorityBefore = snapshotAuthority(world);
          for (const op of orderAuthorityOps(tweaks)) {
            if (op.op !== "set-authority") continue;
            // 分管走权威任职（`applyChanges` 里写），这里只写 cfg/route。
            if (op.field === "roster.fen") continue;
            writeAuthorityField(world, op.field, op.value);
          }
        }

        // 组织/任职变更（纯函数；封驳时业务数据不动，只 revision +1）
        const outcome = applyChanges(ext, ops, verdict, turn, { ext, turn });
        if (outcome.rejected.length > 0) {
          throw new ChangeRejected(outcome.rejected.map((r) => r.reason).join("；"));
        }

        const nextTurn = Number(afterWorld["turn"] ?? turn);
        const activeAfter = (afterWorld["active"] as ActiveItemRow[] | undefined) ?? active;

        // 在办事项随交接转移（只有真的生效才动；封驳不动）。
        // 没指定接班就按引擎规矩挂待圣裁/去掉合办里的自己——**去向在核对阶段已写明**。
        let movedTasks: string[] = [];
        let vacatedTasks: string[] = [];
        if (outcome.applied && plan.leaving.length > 0) {
          for (const l of plan.leaving) {
            if (plan.handoverTo) {
              movedTasks = movedTasks.concat(transferTasks(activeAfter, l.engineName, plan.handoverTo, nextTurn).moved);
            } else {
              vacatedTasks = vacatedTasks.concat(vacateTasks(activeAfter, l.engineName, nextTurn).vacated);
            }
          }
        }

        // 兼容投影随扩展重算（工单 §7：旧字段由统一适配器生成）
        const projection = projectToLegacyRoster(outcome.ext, nextTurn, (n: string) => facets.get(n));
        const nextWorld: Record<string, any> = { ...afterWorld, org_ext: outcome.ext, active: activeAfter };
        if (projection.pending.length === 0) {
          nextWorld.roster = projection.roster.map((r) => ({
            name: r.name,
            post: r.post,
            fac: r.fac,
            org: r.org,
            fen: r.fen,
            since: r.since,
            by: r.by,
          }));
        }

        let returnedFiles: Record<string, Buffer>;
        if (settlementFiles) {
          // 正式动作：目录（含新 backup 与引擎起居注）已由 cmd_act 写好。
          returnedFiles = payloadToDir(settlementFiles);
        } else {
          // 微调/换主职：不推进，但备份 + 起居注必须落。
          const tweakLog = logLine ?? orgLogLine(
            turn,
            String(world["date"] ?? ""),
            `组织变更：${opsLabel(ops)}`,
            actor,
          );
          const committed = await commitNoAdvance({
            files: payloadFiles,
            world: nextWorld,
            logLine: tweakLog,
            artifactId: envelope.artifactRef.artifactId,
            pythonTreeDigest: envelope.artifactRef.pythonTreeDigest,
          });
          if (committed.code !== 0) throw new ChangeError(committed.stderr || "组织变更落库失败", committed.code);
          if (!committed.files) throw new ChangeError("组织变更结算没有返回目录");
          returnedFiles = payloadToDir(committed.files);
          logLine = committed.logLine ?? tweakLog;
        }
        returnedFiles["world.json"] = Buffer.from(JSON.stringify(nextWorld, null, 1), "utf8");

        const delta = computeDirDelta({
          existingEntries,
          sentPaths: pathsToSend,
          returnedFiles,
          isUndo: false,
          latestBackup,
        });
        await writeDirDelta(tx, id, delta);
        const eventLogSeq = await appendEventLogTx(tx, {
          saveId: id,
          line: logLine,
          res: settlementRes,
          kind: settlementKind ?? "行政",
          turn: nextTurn,
          actor: settlementRes ? actor : null,
          edictText: undefined,
        });
        await tx
          .update(saveTable)
          .set({ version: sql`${saveTable.version} + 1`, lastKind: "admin", updatedAt: sql`now()` })
          .where(and(eq(saveTable.id, id), eq(saveTable.userId, auth.user.id)));

        // 审阅 A-2：台账必须和世界同事务落；备份绑定供连续 undo 精确反查。
        const createdBackups = changedBackupPaths(existingEntries, delta);
        const removedBackups = removedBackupPaths(existingEntries, delta);
        await recordAction(tx, auth.user.id, {
          saveId: id,
          versionAfter: current.version + 1,
          actionKind: "apply",
          idempotencyKey: null,
          preDigest: worldDigest(worldBefore),
          postDigest: worldDigest(nextWorld),
          turnBefore,
          turnAfter: nextTurn,
          backupPaths: createdBackups,
          eventLogSeq,
          eventLogSeqs: eventLogSeq != null ? [eventLogSeq] : [],
          artifactId: envelope.artifactRef.artifactId,
        });
        await recordBackupLinks(tx, auth.user.id, id, current.version + 1, createdBackups, "apply");
        await deleteBackupLinks(tx, id, removedBackups);

        return {
          code: 0,
          kind: "change",
          applied: outcome.applied,
          turn: nextTurn,
          verdict: verdict ? { 结果: verdict.结果, 判定: verdict.判定 } : null,
          verdictEffects,
          orgRevision: outcome.ext.revision,
          version: current.version + 1,
          /** R4：撤销后回放要能判断「原来的组织状态是否还在」 */
          org_anchor: orgAnchor(nextWorld),
          notes: outcome.notes,
          authorityBefore,
          logLine,
          handover: {
            leaving: plan.leaving,
            affected: plan.affected,
            handoverTo: plan.handoverTo,
            movedTasks,
            /** 无人接、按规则挂待圣裁的事项 */
            vacatedTasks,
            /** 核对阶段已展示过的去向清单 */
            taskPlan: plan.taskPlan,
            tasks: plan.tasks,
            /** 减兼/撤权后仍需按原职权重验的事项（不是空影响） */
            requiresReview: plan.tasks.filter((t) => t.requiresReview),
          },
          projectionPending: projection.pending,
          /** 世界状态证据：判据不靠 save.version，也不只靠组织摘要（复验 B2/B3） */
          receipt: buildReceipt({
            worldBefore,
            worldAfter: nextWorld,
            turnBefore,
            turnAfter: nextTurn,
          }),
          /** 台账主键里的版本号（审阅 A-1） */
          ledgerVersion: current.version + 1,
        };
      },
      fingerprint,
    ));

    // ── 撤销后的回放不能宣称「仍生效」（复验 B2/B3，审阅 R4 续修） ──
    //
    // 同键同载荷回放的是**当时的回执**。若这期间动作被撤销、组织被取代，
    // 原回执里的 `enabled: true` / `applied: true` 已经与当前状态不符——
    // 界面会因此宣称「已生效」，而实际上世界仍是旧样子。
    //
    // 判据见 `receipt.ts`：世界状态前后摘要 + 回合 + 组织锚点。
    // **不用 save.version**（无关动作也会推进它），**也不只看 org_ext 摘要**
    // （派单/下旨不改组织，撤销后摘要一字不变）。
    //
    // 注意分寸：**不重新执行**（那等于绕过「撤销」这个明确动作），
    // 只是把回执标成 `voided: true` 并说明原因，让调用方知道要重新核对。
    if (replayed) {
      const verdictPayload = await replayVerdict(id, auth.user.id, value);
      if (verdictPayload) return ok(verdictPayload);
    }

    return ok({ ...value, replayed });
  } catch (err) {
    if (err instanceof ReadOnlyVersionGateError) return makeReadOnlyVersionGateResponse(err);
    if (err instanceof ChangeValidationError) return fail(2, err.message, 400);
    if (err instanceof VersionConflict) return fail(409, err.message, 409);
    if (err instanceof BlockedPlan) return fail(3, err.message, 400);
    if (err instanceof ChangeRejected) return fail(3, err.message, 200);
    if (err instanceof ChangeError) return fail(err.code, err.message, err.code === 2 ? 400 : 200);
    if (err instanceof IdempotencyConflict) return fail(409, err.message, 409);
    if (err instanceof IdempotencyPending) return fail(3, err.message, 409);
    return failFromError(err, { code: 1, area: "POST /api/saves/:id/organization/apply" });
  }
}

/** 起居注行：与引擎同一形状（`- R<turn> <date>｜<说明>`）。 */
function orgLogLine(turn: number, date: string, detail: string, actor: string | null): string {
  return `- R${turn} ${date}｜${detail}${actor ? `（据：${actor}）` : ""}`;
}

function opsLabel(ops: ChangeOp[]): string {
  const parts = ops.map((op) => {
    if (op.op === "set-authority") return `职权 ${op.field}`;
    if (op.op === "change-primary") return "主职变更";
    if (op.op === "unassign") return `免任职 ${op.appointmentId}`;
    if (op.op === "assign") return `任 ${op.positionId}`;
    return op.op;
  });
  return [...new Set(parts)].join("、") || "无变更";
}

/**
 * 方案里有「尚无明确规则」的项（工单 §4）：整批不能执行，只能留草稿。
 *
 * 单独一个类型是为了给 400 而不是 200——它不是「办理被驳回」，是**请求不该发**。
 */
class BlockedPlan extends Error {}

/**
 * 从任免类操作里取出「判谁、任还是免」。
 *
 * - `unassign` 免去唯一在任 → `免`
 * - `assign` 给没有在任的人新任一职 → `任`
 *
 * 分类阶段已经确认过这一点（`position-change`），这里只是把它翻译成
 * `do_renmian` 要的两个参数。找不到就返回 null，**不猜**。
 */
function renmianTarget(
  ext: { appointments: { id: string; characterId: string }[]; characters: { id: string; engineName: string }[] },
  op: ChangeOp,
): { name: string; mode: "任" | "免" } | null {
  if (op.op === "unassign") {
    const appt = ext.appointments.find((a) => a.id === op.appointmentId);
    const ch = appt ? ext.characters.find((c) => c.id === appt.characterId) : undefined;
    return ch ? { name: ch.engineName, mode: "免" } : null;
  }
  if (op.op === "assign") {
    const ch = ext.characters.find((c) => c.id === op.characterId);
    return ch ? { name: ch.engineName, mode: "任" } : null;
  }
  return null;
}

export interface ExecuteOrgApplyInput {
  userId: string;
  userRole?: "admin" | "player";
  saveId: string;
  ops: ChangeOp[];
  expectedSaveVersion: number;
  expectedOrgRevision: number | null;
  actor?: string;
  idempotencyKey: string;
}

export async function executeOrgApply(input: ExecuteOrgApplyInput): Promise<Record<string, any>> {
  const req = new Request(`http://local/api/saves/${input.saveId}/organization/apply`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "Idempotency-Key": input.idempotencyKey,
    },
    body: JSON.stringify({
      ops: input.ops,
      expectedSaveVersion: input.expectedSaveVersion,
      expectedOrgRevision: input.expectedOrgRevision,
      actor: input.actor,
    }),
  });
  const res = await POST(req, { params: Promise.resolve({ id: input.saveId }) });
  const body = (await res.json()) as Record<string, any>;
  return {
    code: body.code ?? (body.ok ? 0 : 1),
    ...(body.data ?? {}),
    error: body.error,
  };
}
