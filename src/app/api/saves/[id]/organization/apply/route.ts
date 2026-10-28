import { fetchEngineMeta } from "@/ai/meta";
import { getDb } from "@/db";
import { loadDir } from "@/engine-client/dir";
import { getSave } from "@/engine-client/saves";
import { IdempotencyConflict, IdempotencyPending, scopedIdempotencyKey, withIdempotencyTx } from "@/engine-client/run";
import { ChangeRejected, VersionConflict, applyEnable } from "@/lib/org/changes/enable";
import { classifyBatch, CONTEXT_DEPENDENT_OPS, type ChangeOp } from "@/lib/org/changes/classify";
import {
  ChangeError,
  applyChanges,
  orderAuthorityOps,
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
import { judgeAndApply, judgeAndApplyRenmian } from "@/lib/org/changes/judge";
import { deriveAuthoritySeed } from "@/lib/org/changes/authority-seed";
import { planHandover } from "@/lib/org/changes/plan";
import { transferTasks, vacateTasks, type ActiveItemRow } from "@/lib/org/changes/handover";
import { projectToLegacyRoster } from "@/lib/org/projection";
import { readOrgExt } from "@/lib/org/schema";
import { save as saveTable } from "@/db/schema";
import { writeDir } from "@/engine-client/dir";
import { and, eq, sql } from "drizzle-orm";
import { apiUser, fail, idempotencyKey, ok, payloadFingerprint } from "@/lib/api";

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

        const files = await loadDir(tx, id);
        const rawWorld = files["world.json"];
        if (!rawWorld) throw new ChangeRejected("该存档还没有 world.json");
        const world = JSON.parse(rawWorld.toString("utf8")) as Record<string, any>;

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
            body.expectedSaveVersion as number,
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

          await writeDir(tx, id, {
            ...files,
            "world.json": Buffer.from(JSON.stringify(nextWorld, null, 1), "utf8"),
          });
          await tx
            .update(saveTable)
            .set({ version: sql`${saveTable.version} + 1`, lastKind: "admin", updatedAt: sql`now()` })
            .where(and(eq(saveTable.id, id), eq(saveTable.userId, auth.user.id)));

          return {
            code: 0,
            kind: "enable",
            enabled: true,
            orgRevision: applied.ext.revision,
            version: current.version + 1,
            characters: applied.ext.characters.length,
            positions: applied.ext.positions.length,
            units: applied.ext.units.length,
            appointments: applied.ext.appointments.length,
            classification: applied.classification.counts,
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

        if (diceOps.length === 1) {
          const only = diceOps[0]!;
          if (only.cls === "authority-substantive" && only.op.op === "set-authority") {
            // 实质职权：DC14，判定与后果都在 Python（TS 不重写 eff）
            authorityBefore = snapshotAuthority(world);
            const applied = await judgeAndApply(world, only.op.field, actor, seed);
            verdict = applied.verdict;
            verdictEffects = applied.outcome.效果 ?? [];
            // 成行才写职权字段；封驳时职权不动，后果已由 Python 落进 world
            if (verdict.结果 === "成" || verdict.结果 === "大成") {
              for (const op of orderAuthorityOps(ops)) {
                if (op.op !== "set-authority") continue;
                writeAuthorityField(applied.world, op.field, op.value);
              }
            }
            Object.assign(world, applied.world);
          } else {
            // 任免（新任/去职）：接引擎 `do_renmian`，效果一字不改
            const target = renmianTarget(ext, only.op);
            if (!target) throw new ChangeRejected("找不到任免对象，无法判定");
            const applied = await judgeAndApplyRenmian(world, target.name, target.mode, actor, seed);
            verdict = applied.verdict;
            verdictEffects = applied.outcome.效果 ?? [];
            // `do_renmian` 会顺手写 `posts`；已删（org_ext 才是组织权威）
            Object.assign(world, applied.world);
          }
        } else {
          // 微调：不掷骰，但仍要记快照以便撤销
          const tweaks = ops.filter((o) => o.op === "set-authority");
          if (tweaks.length > 0) authorityBefore = snapshotAuthority(world);
          for (const op of orderAuthorityOps(tweaks)) {
            if (op.op !== "set-authority") continue;
            writeAuthorityField(world, op.field, op.value);
          }
        }

        // 组织/任职变更（纯函数；封驳时业务数据不动，只 revision +1）
        const outcome = applyChanges(ext, ops, verdict, turn, { ext, turn });
        if (outcome.rejected.length > 0) {
          throw new ChangeRejected(outcome.rejected.map((r) => r.reason).join("；"));
        }

        // 在办事项随交接转移（只有真的生效才动；封驳不动）。
        // 没指定接班就按引擎规矩挂待圣裁/去掉合办里的自己——**去向在核对阶段已写明**。
        let movedTasks: string[] = [];
        let vacatedTasks: string[] = [];
        if (outcome.applied && plan.leaving.length > 0) {
          for (const l of plan.leaving) {
            if (plan.handoverTo) {
              movedTasks = movedTasks.concat(transferTasks(active, l.engineName, plan.handoverTo, turn).moved);
            } else {
              vacatedTasks = vacatedTasks.concat(vacateTasks(active, l.engineName, turn).vacated);
            }
          }
        }

        // 兼容投影随扩展重算（工单 §7：旧字段由统一适配器生成）
        const projection = projectToLegacyRoster(outcome.ext, turn, (n: string) => facets.get(n));
        const nextWorld: Record<string, any> = { ...world, org_ext: outcome.ext, active };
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

        await writeDir(tx, id, {
          ...files,
          "world.json": Buffer.from(JSON.stringify(nextWorld, null, 1), "utf8"),
        });
        await tx
          .update(saveTable)
          .set({ version: sql`${saveTable.version} + 1`, lastKind: "admin", updatedAt: sql`now()` })
          .where(eq(saveTable.id, id));

        return {
          code: 0,
          kind: "change",
          applied: outcome.applied,
          verdict: verdict ? { 结果: verdict.结果, 判定: verdict.判定 } : null,
          verdictEffects,
          orgRevision: outcome.ext.revision,
          version: current.version + 1,
          notes: outcome.notes,
          authorityBefore,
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
        };
      },
      fingerprint,
    ));

    return ok({ ...value, replayed });
  } catch (err) {
    if (err instanceof ChangeValidationError) return fail(2, err.message, 400);
    if (err instanceof VersionConflict) return fail(409, err.message, 409);
    if (err instanceof BlockedPlan) return fail(3, err.message, 400);
    if (err instanceof ChangeRejected) return fail(3, err.message, 200);
    if (err instanceof ChangeError) return fail(err.code, err.message, err.code === 2 ? 400 : 200);
    if (err instanceof IdempotencyConflict) return fail(409, err.message, 409);
    if (err instanceof IdempotencyPending) return fail(3, err.message, 409);
    return fail(1, err instanceof Error ? err.message : String(err));
  }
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
