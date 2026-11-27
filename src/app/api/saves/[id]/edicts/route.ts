import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { eventLog, idempotency } from "@/db/schema";
import { getSave } from "@/engine-client/saves";
import {
  IdempotencyConflict,
  IdempotencyPending,
  scopedIdempotencyKey,
  withIdempotencyTx,
} from "@/engine-client/run";
import { validateEdictArgv } from "@/engine-client/argv-whitelist";
import { codeMessage, fieldsToArgv, makeReport, previewEdict, submitEdict } from "@/ai/edict";
import { apiUser, fail, idempotencyKey, ok, payloadFingerprint } from "@/lib/api";
import { failFromError, PlayerFacingError } from "@/lib/api-error";
import { makeReadOnlyVersionGateResponse, ReadOnlyVersionGateError } from "@/lib/versioning/gate";
import { replayVerdict } from "@/lib/org/changes/replay-guard";
import { ambientSecrets, redactLog } from "@/lib/redact";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/saves/:id/edicts：下旨（推进一旬）。
 *
 * 三种入参，优先用**结构化**的那份（工单 §1.3「编辑后以结构化动作提交，不再调模型」）：
 * 1. `argv`    —— 已定好的完整 argv（面板编辑后提交，或本地快路径的结果）；
 * 2. `fields`  —— 面板上的结构化字段，服务端按固定顺序拼 argv；
 * 3. `text`    —— 原话；服务端再走一遍解析（快路径 → 模型），等价于先预览再提交。
 *
 * 原旨一律记入 `note`：编辑过也要留，否则起居注看不出皇上说了什么。
 *
 * T04 三阶段时序（§5.2）：
 * 阶段一：锁外解析与白名单校验（不持 DB 锁）
 * 阶段二：单事务原子结算与事实落库（executeInSaveTx + 模板旬报 + appendEventLogTx + 台账）
 * 阶段三：锁外可选模型旬报润色，按 (saveId, seq) 条件更新 event_log 与回执
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  const key = idempotencyKey(request);
  if (!key) return fail(2, "写接口必须带 Idempotency-Key", 400);

  let body: {
    text?: string;
    argv?: string[];
    fields?: Record<string, string>;
    route?: string;
    action?: Record<string, unknown>;
    expectedSaveVersion?: number;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(2, "请求体不是合法 JSON", 400);
  }

  // 阶段一：锁外解析与白名单校验（不持 DB 锁）
  let argv: string[];
  try {
    argv = await resolveArgv(auth.user.id, id, body);
    validateEdictArgv(argv);
  } catch (err) {
    return failFromError(err, { code: 2, status: 400, area: "POST /api/saves/:id/edicts（解析）" });
  }
  if (argv.length === 0) return fail(2, "缺少可执行的命令", 400);

  const scopedKey = scopedIdempotencyKey("edicts", auth.user.id, id, key);
  const fp = payloadFingerprint({
    saveId: id,
    domain: "edicts",
    argv,
    note: (body.text ?? "").trim() || null,
    expectedSaveVersion: typeof body.expectedSaveVersion === "number" ? body.expectedSaveVersion : null,
  });

  try {
    // 阶段二：单事务原子结算（行锁内先查幂等回放，再验 expectedSaveVersion，原子写档与事实索引）
    const { replayed, value } = await getDb().transaction(async (tx) => {
      return withIdempotencyTx(
        tx,
        scopedKey,
        auth.user.id,
        () =>
          submitEdict(auth.user.id, id, {
            argv,
            note: body.text,
            expectedSaveVersion: typeof body.expectedSaveVersion === "number" ? body.expectedSaveVersion : null,
            tx,
            idempotencyKey: scopedKey,
          }),
        fp,
        key,
      );
    });

    let finalValue = value;
    if (replayed) {
      // 接入 replayVerdict：撤销后同键重放识别已撤销状态（voided: true）
      const verdict = await replayVerdict(id, auth.user.id, value);
      if (verdict) {
        finalValue = { ...value, ...verdict };
      }
    } else if ((finalValue.code === 0 || finalValue.code === 5) && finalValue.eventLogSeq != null) {
      // 阶段三：锁外可选模型旬报润色（失败零影响已提交事实）
      try {
        const res = finalValue.res as Record<string, any> | null;
        const { report: modelReport, src } = await makeReport(
          auth.user.id,
          id,
          res,
          body.text ?? "",
          finalValue.code,
        );
        if (src === "model") {
          const db = getDb();
          // 短事务更新 event_log SET report=:modelReport, report_src='model' WHERE save_id=:id AND seq=:seq AND voided=false
          await db
            .update(eventLog)
            .set({ report: modelReport, reportSrc: "model" })
            .where(
              and(
                eq(eventLog.saveId, id),
                eq(eventLog.seq, finalValue.eventLogSeq),
                eq(eventLog.voided, false),
              ),
            );
          // 同步更新 idempotency 回执中的 report 字段
          finalValue = { ...finalValue, report: modelReport, reportSrc: "model" };
          await db
            .update(idempotency)
            .set({
              response: {
                ...(finalValue as object),
                fp,
              } as never,
            })
            .where(and(eq(idempotency.key, scopedKey), eq(idempotency.userId, auth.user.id)));
        }
      } catch (err) {
        console.error("[edicts] 锁外模型旬报润色失败（已保留确定性模板旬报）：", redactLog(err, ambientSecrets()));
      }
    }

    const payload = { ...finalValue, replayed, message: codeMessage(finalValue.code) };
    if (finalValue.code === 0 || finalValue.code === 5) return ok(payload, finalValue.code);
    return fail(finalValue.code, payload.message, 200);
  } catch (err) {
    if (err instanceof ReadOnlyVersionGateError) return makeReadOnlyVersionGateResponse(err);
    if (err instanceof IdempotencyConflict) return fail(409, err.message, 409);
    if (err instanceof IdempotencyPending) return fail(3, err.message, 409);
    if (err instanceof Error && err.name === "VersionConflict") return fail(409, err.message, 409);
    return failFromError(err, { code: 1, area: "POST /api/saves/:id/edicts" });
  }
}

async function resolveArgv(
  userId: string,
  saveId: string,
  body: {
    text?: string;
    argv?: string[];
    fields?: Record<string, string>;
    route?: string;
    action?: Record<string, unknown>;
  },
): Promise<string[]> {
  if (Array.isArray(body.argv) && body.argv.length > 0) {
    if (!body.argv.every((x) => typeof x === "string")) throw new PlayerFacingError("argv 必须是字符串数组");
    return body.argv;
  }
  // 结构化字段：必须知道 route，否则人事的位置参数会被当成 act 的旗标
  if (body.fields && typeof body.fields === "object") {
    return fieldsToArgv(body.fields, body.route ?? "act");
  }
  if (body.action && typeof body.action === "object") {
    // 兼容 W1 的 `action` 形状（camelCase 字段）
    const a = body.action as Record<string, unknown>;
    const fields: Record<string, string> = {};
    for (const [k, v] of Object.entries(a)) {
      if (v === undefined || v === null || v === "") continue;
      fields[k] = String(v);
    }
    return fieldsToArgv(fields, body.route ?? "act");
  }
  const text = (body.text ?? "").trim();
  if (!text) return [];
  const preview = await previewEdict(userId, saveId, text);
  if (!preview.argv) {
    throw new PlayerFacingError(preview.rejectReason ?? "未能解析成可执行的命令，请改用手填结构");
  }
  return preview.argv;
}
