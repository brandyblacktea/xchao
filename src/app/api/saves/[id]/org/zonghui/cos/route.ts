import { and, eq } from "drizzle-orm";

import { getDb } from "@/db";
import { save, versionBindingProvenance } from "@/db/schema";
import {
  apiUser,
  fail,
  idempotencyKey,
  ok,
  payloadFingerprint,
} from "@/lib/api";
import { failFromError, PlayerFacingError } from "@/lib/api-error";
import { loadFiles, writeDirDelta } from "@/engine-client/dir";
import {
  IdempotencyConflict,
  IdempotencyPending,
  runInSaveTx,
  scopedIdempotencyKey,
  withIdempotencyTx,
} from "@/engine-client/run";
import { readVersionBindingFromDir } from "@/lib/versioning/gate";
import {
  getEngineManifest,
  isZonghuiArtifactCompatible,
  resolveZonghuiArtifact,
} from "@/lib/versioning/manifest";
import { computeBoundStateDigest, signVersionBinding } from "@/lib/versioning/binding";
import type { VersionBindingRecord } from "@/lib/versioning/schema";
import {
  parseProvenanceKeyring,
  supersedeAndIssueVersionBindingProvenanceInTx,
  verifyProvenanceRecordSync,
} from "@/engine-client/v2/provenance";
import { appendEventLogTx } from "@/ai/edict";
import { updateActionRecord } from "@/lib/org/changes/undo-ledger";
import { ambientSecrets, redactLog } from "@/lib/redact";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class SaveNotFoundError extends Error {
  constructor() {
    super("存档不存在");
    this.name = "SaveNotFoundError";
  }
}

/**
 * GET /api/saves/:id/org/zonghui/cos：读取商号名册与持股状态（只读）。
 *
 * 契约：
 * - 验证归属，无效 UUID 或非所属存档返回 404；
 * - 返回 { enabled, upgradeRequired, boundArtifactId?, list, stakes }；
 * - list 剔除 hist 等内部历史字段；
 * - 新局绑定制品原地使用；其他绑定按当前基准制品的 compatibleFrom 判定显式升级。
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  if (!UUID_RE.test(id)) {
    return fail(1, "存档不存在", 404);
  }

  try {
    const [saveRow] = await getDb()
      .select({ id: save.id })
      .from(save)
      .where(
        and(
          eq(save.id, id),
          eq(save.userId, auth.user.id),
          eq(save.archived, false),
        ),
      )
      .limit(1);

    if (!saveRow) {
      return fail(1, "存档不存在", 404);
    }

    const files = await loadFiles(getDb(), id, [
      "world.json",
      "system/version_binding.json",
    ]);
    const world = files["world.json"]
      ? (JSON.parse(files["world.json"].toString("utf8")) as Record<string, any>)
      : null;

    const binding = readVersionBindingFromDir(files);
    const manifest = getEngineManifest();
    const targetArtifact = resolveZonghuiArtifact(binding?.artifactId, manifest);

    let upgradeRequired = false;
    if (binding) {
      upgradeRequired = !isZonghuiArtifactCompatible(binding.artifactId, targetArtifact);
    }

    const enabled = Boolean(world?.zh && world?.cos);
    const rawList = enabled && Array.isArray(world?.cos?.list) ? world.cos.list : [];
    const list = rawList.map((c: any) => ({
      id: c.id,
      name: c.name,
      sector: c.sector,
      prov: c.prov,
      size: c.size,
      val: c.val,
      status: c.status,
      boss: c.boss,
      blurb: c.blurb,
    }));

    const rawStakes = enabled && Array.isArray(world?.zh?.stakes) ? world.zh.stakes : [];
    const stakes = rawStakes.map((s: any) => ({
      co: s.co,
      pct: s.pct,
      cost: s.cost,
      since: s.since,
      div_acc: s.div_acc,
    }));

    return ok({
      enabled,
      upgradeRequired,
      ...(binding?.artifactId ? { boundArtifactId: binding.artifactId } : {}),
      list,
      stakes,
    });
  } catch (err) {
    return failFromError(err, {
      code: 1,
      status: 500,
      area: "GET /api/saves/:id/org/zonghui/cos",
    });
  }
}

/**
 * POST /api/saves/:id/org/zonghui/cos：显式开启商号名册与规则兼容升级。
 *
 * 契约（依据委员会裁决 2026-11-08）：
 * 1. 鉴权与所有权：apiUser()，user_id + save_id 所有权核验，无效 UUID 返回 404；
 * 2. 幂等控制：必须带 Idempotency-Key，缺失返回 400；
 * 3. 单存档锁事务：
 *    ① world.zh 不存在时拒绝（"总会尚未开启，需先开启总会"）；
 *    ② world.cos 已开启时幂等返回当前状态；
 *    ③ 新局制品原地开启商号；其他绑定必须在 current.compatibleFrom 内，否则拒绝；通过后同事务显式升级到 current；
 *       无绑定记录的旧档保持 unbound；
 *    ④ 用新制品执行 `zh co on --by 圣裁（网页开启商号）`；
 *    ⑤ 写入操作台账与起居注 event_log；
 *    ⑥ 任何一步失败整体回滚，不留脏绑定与脏世界；
 * 4. 撤销语义：撤销 zh co on 将世界还原为无 cos 状态，绑定保持开启商号前所选的执行制品。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  if (!UUID_RE.test(id)) {
    return fail(1, "存档不存在", 404);
  }

  const key = idempotencyKey(request);
  if (!key) {
    return fail(2, "写接口必须带 Idempotency-Key", 400);
  }

  let body: { expectedVersion?: number } = {};
  try {
    const text = await request.text();
    if (text.trim().length > 0) {
      body = JSON.parse(text);
    }
  } catch {
    return fail(2, "请求体不是合法 JSON", 400);
  }

  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return fail(2, "请求体必须为对象", 400);
  }

  const scopedKey = scopedIdempotencyKey("org-cos-open", auth.user.id, id, key);
  const fp = payloadFingerprint({ id, body });

  try {
    const { replayed, value } = await getDb().transaction(async (tx) => {
      return withIdempotencyTx(
        tx,
        scopedKey,
        auth.user.id,
        async () => {
          // 1. 行锁获取存档
          const [saveRow] = await tx
            .select()
            .from(save)
            .where(
              and(
                eq(save.id, id),
                eq(save.userId, auth.user.id),
                eq(save.archived, false),
              ),
            )
            .for("update")
            .limit(1);

          if (!saveRow) {
            throw new SaveNotFoundError();
          }

          if (
            body.expectedVersion !== undefined &&
            saveRow.version !== body.expectedVersion
          ) {
            const err = new Error(
              `版本不匹配：库中 ${saveRow.version}，请求 ${body.expectedVersion}`,
            );
            err.name = "VersionConflict";
            throw err;
          }

          // 2. 加载文件与当前版本绑定
          const loadedFiles = await loadFiles(tx, id, [
            "world.json",
            "abm_state.npz",
            "system/version_binding.json",
          ]);
          const world = loadedFiles["world.json"]
            ? (JSON.parse(loadedFiles["world.json"].toString("utf8")) as Record<string, any>)
            : null;

          // ① 检查 world.zh 是否存在；若无则返回人话报错
          if (!world || !world.zh) {
            throw new PlayerFacingError("总会尚未开启，需先开启总会");
          }

          // ② 若已开启 world.cos：幂等返回当前状态
          if (world.cos) {
            return {
              enabled: true,
              message: "商号名册已开启",
              cos: world.cos,
              stakes: world.zh?.stakes ?? [],
              version: saveRow.version,
            };
          }

          // ③ 规则制品兼容性校验与绑定改写
          const oldBinding = readVersionBindingFromDir(loadedFiles);
          const manifest = getEngineManifest();
          const targetArtifact = resolveZonghuiArtifact(oldBinding?.artifactId, manifest);

          let upgradeFromArtifactId: string | undefined;
          let bindingUpgrade: {
            fromArtifactId: string;
            toArtifactId: string;
            priorDeclaredRef?: string | null;
          } | undefined;

          if (oldBinding) {
            // 必须在兼容列表内
            const isCurrent = oldBinding.artifactId === targetArtifact.artifactId;
            const isCompatible = isZonghuiArtifactCompatible(oldBinding.artifactId, targetArtifact);

            if (!isCompatible) {
              throw new PlayerFacingError("需要规则版本升级");
            }

            // 绑定已是当前制品时跳过改写，只有绑定在 compatibleFrom 内、且不是当前制品时才改写为 explicit_upgrade
            if (!isCurrent) {
              const priorDeclaredRef = oldBinding.artifactId;
              const worldBytes = loadedFiles["world.json"] as Buffer;
              const npzBytes = loadedFiles["abm_state.npz"] as Buffer | undefined;
              const boundStateDigest = computeBoundStateDigest(worldBytes, npzBytes);

              const newBinding: VersionBindingRecord = {
                schemaVersion: "v1",
                saveId: id,
                userId: auth.user.id,
                originKind: "explicit_upgrade",
                boundAtSaveVersion: saveRow.version,
                boundAtTurn: Number(world.turn ?? 0),
                priorDeclaredRef,
                artifactId: targetArtifact.artifactId,
                commitSha: targetArtifact.commitSha,
                pythonTreeDigest: targetArtifact.pythonTreeDigest,
                tsAdapterId: targetArtifact.tsAdapter.id,
                tsAdapterDigest: targetArtifact.tsAdapter.digest,
                configDigest: targetArtifact.configDigest,
                boundStateDigest,
                dataFormatVersions: targetArtifact.dataFormatVersions,
                rngSpec: targetArtifact.rngSpec,
              };
              const signedBinding = signVersionBinding(newBinding);
              const newBindingBytes = Buffer.from(
                JSON.stringify(signedBinding, null, 2),
                "utf8",
              );

              await writeDirDelta(tx, id, {
                upserts: {
                  "system/version_binding.json": newBindingBytes,
                },
                deletes: [],
              });

              const oldBindingBytes = loadedFiles["system/version_binding.json"];
              const provenanceKeyring = parseProvenanceKeyring();
              if (provenanceKeyring && oldBindingBytes) {
                const [priorActive] = await tx
                  .select()
                  .from(versionBindingProvenance)
                  .where(
                    and(
                      eq(versionBindingProvenance.userId, auth.user.id),
                      eq(versionBindingProvenance.saveId, id),
                      eq(versionBindingProvenance.status, "active"),
                    ),
                  )
                  .for("update");
                if (
                  priorActive &&
                  verifyProvenanceRecordSync({
                    keyring: provenanceKeyring,
                    grantRow: priorActive,
                    binding: oldBinding,
                    bindingBytes: oldBindingBytes,
                    ctx: { saveId: id, userId: auth.user.id },
                  })
                ) {
                  await supersedeAndIssueVersionBindingProvenanceInTx(tx, {
                    existingActiveId: priorActive.id,
                    keyring: provenanceKeyring,
                    userId: auth.user.id,
                    saveId: id,
                    originKind: "explicit_upgrade",
                    issuedBy: "explicit_upgrade",
                    binding: signedBinding,
                    bindingBytes: newBindingBytes,
                  });
                }
              }

              upgradeFromArtifactId = oldBinding.artifactId;
              bindingUpgrade = {
                fromArtifactId: oldBinding.artifactId,
                toArtifactId: targetArtifact.artifactId,
                priorDeclaredRef,
              };
            }
          }

          // ④ 用新制品执行 zh co on --by 圣裁（网页开启商号）
          const out = await runInSaveTx(tx, {
            saveId: id,
            userId: auth.user.id,
            kind: "admin",
            argv: ["zh", "co", "on", "--by", "圣裁（网页开启商号）"],
            artifactId: targetArtifact.artifactId,
            idempotencyKey: scopedKey,
          });

          if (out.code !== 0 || !out.persisted) {
            console.error(
              "[zh co on error]",
              redactLog(
                `[saveId=${id}] code=${out.code} persisted=${out.persisted} stderr=${out.stderr} stdout=${out.stdout}`,
                ambientSecrets(),
              ),
            );
            throw new PlayerFacingError("开启商号名册失败，请稍后重试");
          }

          // ⑤ 追加起居注事件 event_log
          let parsedStdout: Record<string, any> | null = null;
          try {
            parsedStdout = JSON.parse(out.stdout);
          } catch {}

          let eventLogSeq: number | undefined;
          if (out.logLine) {
            eventLogSeq = await appendEventLogTx(tx, {
              saveId: id,
              turn: Number(world.turn ?? 0),
              kind: "行政",
              line: out.logLine,
              edictText: "圣裁（网页开启商号）",
              res: parsedStdout,
            });
          }

          // ⑥ 写台账：zh co on 走 runInSaveTx 自动 recordAction，
          // 依据委员会裁决：把绑定改写（旧制品→新制品）与起居注 seq 写进这条 action 的记录里，不要另起一条
          await updateActionRecord(tx, id, out.version, {
            ...(bindingUpgrade
              ? {
                  upgradeFromArtifactId,
                  bindingUpgrade,
                }
              : {}),
            ...(eventLogSeq !== undefined
              ? { eventLogSeq, eventLogSeqs: [eventLogSeq] }
              : {}),
          });

          // ⑥ 读取更新后的世界状态返回
          const afterFiles = await loadFiles(tx, id, ["world.json"]);
          const afterWorld = afterFiles["world.json"]
            ? (JSON.parse(afterFiles["world.json"].toString("utf8")) as Record<string, any>)
            : null;

          return {
            enabled: true,
            message: "商号名册开启成功",
            cos: afterWorld?.cos,
            stakes: afterWorld?.zh?.stakes ?? [],
            version: out.version,
          };
        },
        fp,
        key,
      );
    });

    return ok({ ...value, replayed });
  } catch (err: any) {
    if (err instanceof SaveNotFoundError) {
      return fail(1, "存档不存在", 404);
    }
    if (err instanceof PlayerFacingError) {
      return fail(2, err.message, 400);
    }
    if (err && err.name === "VersionConflict") {
      return fail(409, err.message, 409);
    }
    if (err instanceof IdempotencyConflict) {
      return fail(409, err.message, 409);
    }
    if (err instanceof IdempotencyPending) {
      return fail(3, err.message, 409);
    }
    return failFromError(err, {
      code: 1,
      status: 500,
      area: "POST /api/saves/:id/org/zonghui/cos",
    });
  }
}
