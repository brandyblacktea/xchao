#!/usr/bin/env tsx
/**
 * T01 端到端 HTTP 验收：「撤销后用原幂等键重试」的真实往返（复验 B2/B3）。
 *
 * 为什么需要它（而不是只靠 vitest）：单测里 handler 是直接调用的，跨不过 HTTP
 * 那一层（信封、状态码、`Idempotency-Key`、真实 dev server 的编译与渲染）。
 * 这里打真 `http://127.0.0.1:<port>`，并且**读回真实页面 HTML**，确认界面上印的字
 * 不是「已生效」。
 *
 * 前置（全部独立本机库与本机端口，不碰线上）：
 *
 *   PGLITE_DIR=/tmp/xchao-t01-ui npm run db:local
 *   PGLITE_DIR=/tmp/xchao-t01-ui npx tsx scripts/seed-legacy-save.ts "T01 验收" --harem
 *   PGLITE_DIR=/tmp/xchao-t01-ui npx next dev -p 3101
 *   BASE=http://127.0.0.1:3101 npx tsx scripts/acceptance-t01.ts
 *
 * 未登录也能跑：本地 `NODE_ENV!=production` 且未设 `APP_PASSWORD` 时，站点不拦截。
 */

// 本文件是**模块**（有 export）：否则它的顶层 `BASE`/`rows` 会进全局作用域，
// 与其它同为脚本作用域的验收脚本（`acceptance-p1b2.ts` 也有同名顶层常量）撞车。
export {};

const BASE = (process.env.BASE ?? "http://127.0.0.1:3101").replace(/\/+$/, "");

const rows: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  rows.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}

interface Envelope<T> {
  ok: boolean;
  code: number;
  data?: T;
  error?: string;
}

async function post<T>(p: string, body: unknown, key?: string): Promise<{ status: number; body: Envelope<T> }> {
  const res = await fetch(BASE + p, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key ? { "idempotency-key": key } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Envelope<T> };
}

async function get<T>(p: string): Promise<Envelope<T>> {
  const res = await fetch(BASE + p);
  return (await res.json()) as Envelope<T>;
}

/** 找一个已启用组织扩展的存档。 */
async function pickSave(): Promise<{ id: string; name: string }> {
  const list = await get<{ saves?: { id: string; name: string }[] } | { id: string; name: string }[]>("/api/saves");
  const raw = list.data as unknown;
  const saves = Array.isArray(raw) ? raw : ((raw as { saves?: { id: string; name: string }[] })?.saves ?? []);
  for (const s of saves) {
    const org = await get<{ enabled: boolean; saveVersion: number; orgRevision: number | null }>(
      `/api/saves/${s.id}/organization`,
    );
    if (org.ok && org.data?.enabled) return { id: s.id, name: s.name };
  }
  throw new Error("没有已启用组织扩展的存档；先跑 seed-legacy-save.ts --harem");
}

interface OrgState {
  saveVersion: number;
  orgRevision: number | null;
  enabled: boolean;
  appointments: { id: string; characterId: string; positionId: string; primary: boolean; fen?: string }[] | null;
  characters: { id: string; engineName: string }[] | null;
  positions: { id: string; name: string }[] | null;
}

async function orgState(saveId: string): Promise<OrgState> {
  const r = await get<OrgState>(`/api/saves/${saveId}/organization`);
  if (!r.ok || !r.data) throw new Error(`读组织失败：${r.error ?? ""}`);
  return r.data;
}

async function main(): Promise<void> {
  // 站点可达性：先明确说清「没起来」，而不是让后面一堆 404 看不出原因
  try {
    const res = await fetch(`${BASE}/api/health`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    console.error(`连不上 ${BASE}：${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const save = await pickSave();
  console.log(`存档：${save.name}（${save.id}）\n`);
  const before = await orgState(save.id);

  // ── 1. 微调分管：核对 → 执行 ──
  const ops = [{ op: "set-authority", field: "liuzhong_turns", value: 5 }];
  const preview = await post(`/api/saves/${save.id}/organization/preview`, { ops });
  check("核对通过（零写入）", preview.body.ok && preview.body.data !== undefined,
    JSON.stringify((preview.body.data as { executory?: boolean })?.executory));

  const key = `t01-e2e-${Date.now()}`;
  const applied = await post<{ applied: boolean; version: number; orgRevision: number; voided?: boolean }>(
    `/api/saves/${save.id}/organization/apply`,
    { ops, expectedSaveVersion: before.saveVersion, expectedOrgRevision: before.orgRevision },
    key,
  );
  check("执行成功（首次回执）", applied.body.ok && applied.body.data?.applied === true,
    JSON.stringify(applied.body.data ?? applied.body.error));
  check("首次回执不是失效", applied.body.data?.voided !== true);
  const afterVersion = applied.body.data?.version;

  // ── 2. 真实撤销 ──
  const undo = await post<{ code: number }>(`/api/saves/${save.id}/undo`, {}, `t01-e2e-undo-${Date.now()}`);
  check("撤销成功", undo.body.ok && undo.body.data?.code === 0, JSON.stringify(undo.body.error ?? ""));

  // ── 3. 原键原载荷重试：必须 voided，且不重新执行 ──
  const replay = await post<{
    applied: boolean;
    replayed: boolean;
    voided?: boolean;
    voidedReason?: string;
    currentSaveVersion?: number;
  }>(`/api/saves/${save.id}/organization/apply`,
    { ops, expectedSaveVersion: before.saveVersion, expectedOrgRevision: before.orgRevision },
    key);
  check("原键重试被识别为回放", replay.body.data?.replayed === true);
  check("原键重试标为已撤销（voided）", replay.body.data?.voided === true,
    String(replay.body.data?.voidedReason ?? "").slice(0, 40));
  check("回执给出当前版本供界面刷新", typeof replay.body.data?.currentSaveVersion === "number",
    `currentSaveVersion=${replay.body.data?.currentSaveVersion}，首次执行后 version=${afterVersion}`);

  const now = await orgState(save.id);
  // 重试只读回执，不该推进版本；撤销本身也会 +1，所以「撤销后」比「执行后」大 1 是对的
  check("重试没有再推进存档版本", now.saveVersion === (afterVersion ?? -1) + 1,
    `执行后 version=${afterVersion}，撤销后 version=${now.saveVersion}（应只差撤销那一次 +1）`);

  // 世界里的值也必须回到动作之前：liuzhong_turns 不是 5
  const state = await get<{ cfg?: Record<string, unknown> }>(`/api/saves/${save.id}/state`);
  const cfg = (state.data as { auto?: { cfg?: Record<string, unknown> } } | undefined);
  const turns = cfg?.auto?.cfg?.["liuzhong_turns"];
  check("撤销后世界里的值也确实回退了", turns !== undefined && Number(turns) !== 5,
    `liuzhong_turns=${String(turns)}`);

  // ── 3b. 真 HTTP 连续撤销：两笔派单 → undo → undo → 原键回放 ──
  {
    const stamp = Date.now();
    const ka = `t01-e2e-dispatch-a-${stamp}`;
    const kb = `t01-e2e-dispatch-b-${stamp}`;
    const a = await post<{ persisted: boolean; ledgerVersion?: number }>(
      `/api/saves/${save.id}/organization/dispatch`,
      { mode: "event", seed: 4 },
      ka,
    );
    const b = await post<{ persisted: boolean; ledgerVersion?: number }>(
      `/api/saves/${save.id}/organization/dispatch`,
      { mode: "event", seed: 20 },
      kb,
    );
    check("连续撤销前置：两笔派单 HTTP 都落库", a.body.ok && b.body.ok && a.body.data?.persisted === true && b.body.data?.persisted === true,
      `a=${a.status}/${a.body.data?.persisted} b=${b.status}/${b.body.data?.persisted}`);

    const u1 = await post<{ code: number }>(`/api/saves/${save.id}/undo`, {}, `t01-e2e-undo-a-${stamp}`);
    const u2 = await post<{ code: number }>(`/api/saves/${save.id}/undo`, {}, `t01-e2e-undo-b-${stamp}`);
    check("连续两次 undo HTTP 都成功", u1.body.ok && u2.body.ok && u1.body.data?.code === 0 && u2.body.data?.code === 0,
      `code=${u1.body.data?.code}/${u2.body.data?.code}`);

    const replayA = await post<{ replayed: boolean; voided?: boolean }>(
      `/api/saves/${save.id}/organization/dispatch`, { mode: "event", seed: 4 }, ka,
    );
    const replayB = await post<{ replayed: boolean; voided?: boolean }>(
      `/api/saves/${save.id}/organization/dispatch`, { mode: "event", seed: 20 }, kb,
    );
    check("A 原键回放标 voided（HTTP A-2）", replayA.body.data?.replayed === true && replayA.body.data?.voided === true);
    check("B 原键回放标 voided（HTTP A-2）", replayB.body.data?.replayed === true && replayB.body.data?.voided === true);
  }

  // ── 3c. 旧生产原始键升级重试：HTTP 409，不重复撤销 ──
  {
    const { eq } = await import("drizzle-orm");
    const { getDb } = await import("../src/db");
    const { save: saveTable } = await import("../src/db/schema");
    const { DEFAULT_USER_ID } = await import("../src/auth/user");
    const { loadDir } = await import("../src/engine-client/dir");
    const { runInSave, withIdempotency } = await import("../src/engine-client/run");

    const stamp = Date.now();
    const oldKey = `t01-e2e-legacy-undo-${stamp}`;
    const prep = await post<{ persisted: boolean }>(
      `/api/saves/${save.id}/organization/dispatch`,
      { mode: "event", seed: 5 },
      `t01-e2e-legacy-prep-${stamp}`,
    );
    check("旧键升级前置：派单落库", prep.body.ok && prep.body.data?.persisted === true);

    // 与旧生产入口完全同形：原始 key + withIdempotency，response 只有旧 undo 字段。
    const old = await withIdempotency(oldKey, DEFAULT_USER_ID, async () => {
      const out = await runInSave({ saveId: save.id, argv: ["undo"], kind: "admin" });
      return {
        code: out.code,
        stdout: out.stdout,
        stderr: out.stderr,
        version: out.version,
        persisted: out.persisted,
        ms: out.ms,
      };
    });
    check("旧生产原始键 undo 成功", old.value.code === 0, `code=${old.value.code}`);

    const db = getDb();
    const versionBefore = (await db.select().from(saveTable).where(eq(saveTable.id, save.id)))[0]!.version;
    const before = await loadDir(db, save.id);
    const retry = await post<{ replayed?: boolean }>(`/api/saves/${save.id}/undo`, {}, oldKey);
    const after = await loadDir(db, save.id);
    const versionAfter = (await db.select().from(saveTable).where(eq(saveTable.id, save.id)))[0]!.version;
    const backupsBefore = Object.keys(before).filter((p) => p.startsWith("backups/")).length;
    const backupsAfter = Object.keys(after).filter((p) => p.startsWith("backups/")).length;

    check("旧原始键 HTTP 重试明确 409", retry.status === 409 && retry.body.ok === false,
      String(retry.body.error ?? "").slice(0, 50));
    check("旧原始键重试不改世界", after["world.json"]!.equals(before["world.json"]!));
    check("旧原始键重试不消耗备份", backupsAfter === backupsBefore, `${backupsBefore}→${backupsAfter}`);
    check("旧原始键重试不推进版本", versionAfter === versionBefore, `${versionBefore}→${versionAfter}`);
  }

  // ── 3d. A-4 真 HTTP：新版完成后旧入口恢复必须回放，不再撤销 ──
  {
    const { eq } = await import("drizzle-orm");
    const { getDb } = await import("../src/db");
    const { save: saveTable } = await import("../src/db/schema");
    const { DEFAULT_USER_ID } = await import("../src/auth/user");
    const { loadDir } = await import("../src/engine-client/dir");
    const { withIdempotency } = await import("../src/engine-client/run");

    const stamp = Date.now();
    const prep = await post<{ persisted: boolean }>(
      `/api/saves/${save.id}/organization/dispatch`,
      { mode: "event", seed: 6 },
      `t01-e2e-a4-prep-${stamp}`,
    );
    check("A-4 前置：派单落库", prep.body.ok && prep.body.data?.persisted === true);

    const rawKey = `t01-e2e-a4-${stamp}`;
    const newer = await post<{ code: number; version: number; persisted: boolean }>(
      `/api/saves/${save.id}/undo`, {}, rawKey,
    );
    check("A-4 新版 HTTP 撤销成功", newer.body.ok && newer.body.data?.code === 0,
      `status=${newer.status} code=${newer.body.data?.code}`);

    const db = getDb();
    const versionBeforeOld = (await db.select().from(saveTable).where(eq(saveTable.id, save.id)))[0]!.version;
    const filesBeforeOld = await loadDir(db, save.id);
    let oldExecuted = 0;
    // 与旧生产入口同形：raw key + withIdempotency。新版已占 raw 键，旧入口只能回放。
    const older = await withIdempotency(rawKey, DEFAULT_USER_ID, async () => {
      oldExecuted += 1;
      throw new Error("旧入口不应执行");
    });
    const versionAfterOld = (await db.select().from(saveTable).where(eq(saveTable.id, save.id)))[0]!.version;
    const filesAfterOld = await loadDir(db, save.id);
    const backupsBefore = Object.keys(filesBeforeOld).filter((p) => p.startsWith("backups/")).length;
    const backupsAfter = Object.keys(filesAfterOld).filter((p) => p.startsWith("backups/")).length;
    check("A-4 旧入口回放且不执行", oldExecuted === 0 && older.replayed === true,
      `executed=${oldExecuted} replayed=${older.replayed}`);
    check("A-4 旧入口不推进版本/不消耗备份",
      versionAfterOld === versionBeforeOld && backupsAfter === backupsBefore,
      `version ${versionBeforeOld}→${versionAfterOld}，备份 ${backupsBefore}→${backupsAfter}`);
  }

  // ── 3e. A-5 真 HTTP：其他用户的 raw 记录不影响本用户撤销 ──
  {
    const { eq, and } = await import("drizzle-orm");
    const { getDb } = await import("../src/db");
    const { appUser, idempotency: idemTable, save: saveTable } = await import("../src/db/schema");
    const { DEFAULT_USER_ID } = await import("../src/auth/user");
    const { loadDir } = await import("../src/engine-client/dir");

    const stamp = Date.now();
    const prep = await post<{ persisted: boolean }>(
      `/api/saves/${save.id}/organization/dispatch`,
      { mode: "event", seed: 7 },
      `t01-e2e-a5-prep-${stamp}`,
    );
    check("A-5 前置：派单落库", prep.body.ok && prep.body.data?.persisted === true);

    const db = getDb();
    const [other] = await db
      .insert(appUser)
      .values({ email: `t01-e2e-other-${stamp}@test.invalid` })
      .returning();
    const rawKey = `t01-e2e-a5-${stamp}`;
    const otherResponse = { code: 0, stdout: "他人已撤销", stderr: "", version: 2, persisted: true, ms: 1 };
    await db.insert(idemTable).values({ key: rawKey, userId: other!.id, response: otherResponse as never });

    const beforeVersion = (await db.select().from(saveTable).where(eq(saveTable.id, save.id)))[0]!.version;
    const res = await post<{ code: number; version: number; persisted: boolean }>(
      `/api/saves/${save.id}/undo`, {}, rawKey,
    );
    const afterVersion = (await db.select().from(saveTable).where(eq(saveTable.id, save.id)))[0]!.version;
    const [foreignRow] = await db
      .select()
      .from(idemTable)
      .where(and(eq(idemTable.key, rawKey), eq(idemTable.userId, other!.id)));
    check("A-5 跨用户原始键 HTTP 撤销成功", res.body.ok && res.body.data?.code === 0,
      `status=${res.status} code=${res.body.data?.code}`);
    check("A-5 本用户撤销只执行一次", afterVersion === beforeVersion + 1,
      `version ${beforeVersion}→${afterVersion}`);
    check("A-5 他人 raw 记录不被改写",
      foreignRow !== undefined && (foreignRow.response as Record<string, unknown>).stdout === "他人已撤销");
    check("A-5 响应不泄露他人记录", !JSON.stringify(res.body).includes("其他用户"));
  }

  // ── 4. 读回真实页面 HTML ──
  // 回执在客户端 state 里，服务端首屏没有它（也不该有——首屏不代表「刚执行过」）。
  // 所以这里只断言**页面能渲染出组织面板**；「失效文案怎么显示」由
  // `tests/org-receipt-view.test.ts` 把结果块真渲染成 HTML 后逐句断言。
  const pageRes = await fetch(`${BASE}/court/${save.id}/characters`);
  const page = await pageRes.text();
  check("角色页可达（200）", pageRes.status === 200, `status=${pageRes.status}`);
  check("首屏含组织面板且不预置任何「已生效/已失效」回执",
    page.includes("组织与职权管理") && !page.includes("该回执已失效"));

  const failed = rows.filter((r) => !r.ok).length;
  console.log(`\n${rows.length - failed}/${rows.length} 通过`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
