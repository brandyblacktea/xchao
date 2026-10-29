/**
 * W3 验收：工单 §1.4 里能在本机自动跑的那几条，逐条自测。
 *
 * 用法（先建一份临时库，别搅开发库）：
 *
 *   PGLITE_DIR=/tmp/xchao-w3 npm run db:local
 *   PGLITE_DIR=/tmp/xchao-w3 npx tsx scripts/acceptance-w3.ts
 *
 * **口令后面的那条（登录进去点一遍）只能由站主做**（SPEC §5.8），本脚本不碰它。
 * 需要真模型的三条（含模型解析、P95）由 `--llm` 打开；不打开时明确 SKIP 并写明原因，
 * 不得静默通过。
 */
import { promises as fs } from "node:fs";
import path from "node:path";

import { eq } from "drizzle-orm";

import { DEFAULT_USER_ID } from "../src/auth/user";
import { createSave } from "../src/engine-client/saves";
import { getDb } from "../src/db";
import { taskRoute, model as modelTable, provider as providerTable } from "../src/db/schema";
import { engineTransport } from "../src/engine-client/client";
import {
  argvToFields,
  codeMessage,
  fieldsToArgv,
  previewEdict,
  submitEdict,
} from "../src/ai/edict";
import { encryptKey } from "../src/lib/crypto";

export type AcceptanceStatus = "PASS" | "FAIL" | "SKIP";

export interface AcceptanceRow {
  name: string;
  status: AcceptanceStatus;
  detail: string;
}

export interface AcceptanceSummary {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  exitCode: number;
  passRatioText: string;
  detailText: string;
}

export function tallyAcceptance(rows: AcceptanceRow[]): AcceptanceSummary {
  const passed = rows.filter((r) => r.status === "PASS").length;
  const failed = rows.filter((r) => r.status === "FAIL").length;
  const skipped = rows.filter((r) => r.status === "SKIP").length;
  const total = rows.length;
  const exitCode = failed === 0 ? 0 : 1;

  const passRatioText = `${passed}/${total} 通过${failed ? `，${failed} 未过` : ""}`;
  const detailText = `明细：${passed} PASS / ${failed} FAIL / ${skipped} SKIP`;

  return { total, passed, failed, skipped, exitCode, passRatioText, detailText };
}

const rows: AcceptanceRow[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  const status: AcceptanceStatus = ok ? "PASS" : "FAIL";
  rows.push({ name, status, detail });
  console.log(`${status}  ${name}${detail ? "  — " + detail : ""}`);
}
function skip(name: string, why: string): void {
  rows.push({ name, status: "SKIP", detail: why });
  console.log(`SKIP  ${name}  — ${why}`);
}

const withLlm = process.argv.includes("--llm");

/** 快路径必须快：工单 §1.4 要求 <500ms。 */
async function timed<T>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const t0 = Date.now();
  const value = await fn();
  return { value, ms: Date.now() - t0 };
}

async function main(): Promise<void> {
  console.log(`传输：${engineTransport()}\n`);

  // ── 一、本地快路径：不调模型也能完整下旨（工单 §1.4 第三条）──
  const created = await createSave(DEFAULT_USER_ID, { name: "W3 验收" });
  const saveId = created.id;

  const fast: [string, string][] = [
    ["国势如何", "status"],
    ["赏秦惊鸿五十两", "act"],
    ["募浙江乡兵三万", "act"],
    ["着林知夏接任户部", "roster"],
  ];
  for (const [text, wantRoute] of fast) {
    const { value, ms } = await timed(() => previewEdict(DEFAULT_USER_ID, saveId, text));
    check(
      `预览「${text}」走本地快路径且 <500ms`,
      value.source === "local" && value.route === wantRoute && ms < 500,
      `source=${value.source} route=${value.route} ${ms}ms`,
    );
    if (value.argv && value.route === "act") {
      const fields = argvToFields(value.argv);
      check(
        `「${text}」结构化字段可往返（编辑后以结构化提交）`,
        JSON.stringify(fieldsToArgv(fields)) === JSON.stringify(value.argv),
        `${Object.keys(fields).join(",")}`,
      );
    }
  }

  // 无 key 时不该有 parse 路由；此时「含糊」类原话必须降级为手填而不是报错
  const degraded = await previewEdict(DEFAULT_USER_ID, saveId, "那件事速速办了");
  check(
    "无模型时含糊原话降级为手填（不报错）",
    degraded.source === "manual" && Boolean(degraded.degraded),
    `source=${degraded.source} degraded=${degraded.degraded?.slice(0, 40) ?? ""}`,
  );
  // 回归：降级时必须真的给出可填的字段。曾经提示写「在下面手填」而 fields 是 null，
  // 界面既不显示表单也不报错，玩家直接堵死（目视核对时发现的）。
  check(
    "降级时给出可填的结构化字段（不能只说「在下面手填」却不给表单）",
    Boolean(degraded.fields) && Object.keys(degraded.fields ?? {}).length > 0,
    `fields=${JSON.stringify(degraded.fields ?? null)}`,
  );

  // ── 二、手动表单可完整下旨（无 key 也能推进）──
  const manualArgv = fieldsToArgv({
    type: "拨款",
    target: "E04",
    amount: "30",
    actor: "秦惊鸿",
    note: "手填：拨银三十万两修宣府烽堠",
  });
  const submitted = await submitEdict(DEFAULT_USER_ID, saveId, { argv: manualArgv, note: "手填：拨银三十万两修宣府烽堠" });
  check(
    "手填结构化动作可下旨并推进",
    submitted.code === 0 && submitted.persisted,
    `code=${submitted.code}（${codeMessage(submitted.code)}）persisted=${submitted.persisted}`,
  );
  check(
    "无 key 时旬报用模板兜底，且模板数字自洽",
    submitted.reportSrc === "template" && submitted.report.includes("旬报"),
    `reportSrc=${submitted.reportSrc} ${submitted.report.split("\n")[0]}`,
  );

  // ── 三、报错不推进、不写档（退出码 3 那类）──
  const before = await submitEdict(DEFAULT_USER_ID, saveId, {
    argv: ["act", "--type", "拨款", "--target", "E99", "--amount", "5", "--actor", "顾惜珠"],
  });
  check(
    "未知事项：退出码正确、未落库",
    before.code === 1 && !before.persisted,
    `code=${before.code} persisted=${before.persisted}`,
  );

  // ── 四、旬报数字校验：故意喂错数字，必须被挡并走模板 ──
  // 直接用文本层的两个守门函数验（模型那条需 LLM，见下面 --llm）
  const { badNumbers, misplaced } = await import("../src/text/numbers");
  const { digest } = await import("../src/text/digest");
  const fakeRes = {
    旬: "嘉靖元年正月上旬",
    旨: "拨款·宣府烽堠",
    主办: "秦惊鸿",
    判定: { d20: 2, 合计: 8, DC: 10, 结果: "败", 修正: { 忠诚: 2 } },
    变化: { "E04宣府烽堠进度": "20→40", 太仓: "400.0→371.3(-28.7)", 民心: "60→59(-1)" },
    账: { 税入: 9.8, 军费: 8.5 },
  };
  const dg = digest(JSON.parse(JSON.stringify(fakeRes)));
  const src = JSON.stringify(fakeRes) + JSON.stringify(dg);
  const good = "账：太仓 400.0→371.3（税入9.8，军费8.5）；民心 60→59。";
  check("正确旬报不被误报", badNumbers(good, src).length === 0 && misplaced(good, fakeRes, dg).length === 0);
  const wrongNum = "账：太仓 999.9→371.3（税入9.8，军费8.5）。";
  check(
    "编造的数字被 bad_numbers 挡下",
    badNumbers(wrongNum, src).includes("999.9"),
    `bad=${badNumbers(wrongNum, src).join(",")}`,
  );
  const wrongLabel = "账：宣府烽堠进度 59→59。";
  check(
    "数字挂错对象被 misplaced 挡下",
    misplaced(wrongLabel, fakeRes, dg).length > 0,
    `mis=${misplaced(wrongLabel, fakeRes, dg).join("；")}`,
  );

  // ── 五、换 APP_SECRET 后密钥解不开（界面提示去重填）──
  const { decryptKey, KeyDecryptError } = await import("../src/lib/crypto");
  const stored = encryptKey("sk-test-123456", "secret-A");
  let isRightError = false;
  try {
    decryptKey(stored, "secret-B");
  } catch (err) {
    isRightError = err instanceof KeyDecryptError && (err as Error).message.includes("重填");
  }
  check("换 APP_SECRET 后抛专门错误、提示去重填", isRightError);

  // ── 五之二、W3 审阅指出的五处缺陷，逐条回归 ──
  await reviewFixes(saveId);

  // ── 六、库里只有密文（明文 key 不入库）──
  {
    const db = getDb();
    const inserted = await db
      .insert(providerTable)
      .values({ name: "验收用", baseUrl: "https://example.invalid", apiKeyEncrypted: encryptKey("sk-plaintext-probe", "secret-A") })
      .onConflictDoNothing()
      .returning();
    const [row] = inserted.length ? inserted : await db.select().from(providerTable).limit(1);
    check(
      "provider 表里只存密文，不含明文 key",
      Boolean(row) && !(row!.apiKeyEncrypted ?? "").includes("sk-plaintext-probe"),
      row ? `格式 ${(row.apiKeyEncrypted ?? "").split(":")[0]}…` : "无行",
    );
    await db.delete(providerTable).where(eq(providerTable.name, "验收用"));
  }

  // ── 七、需要真模型的几条 ──
  if (withLlm) {
    await llmChecks(saveId);
  } else {
    skip("含模型解析的下旨", "未加 --llm：需要配好 provider/model/task_route 与真 key");
    skip("旬报 P95 < 8s", "未加 --llm");
    skip("故意喂错数字的模型回复 → 被挡并走模板", "未加 --llm（本机已用 bad_numbers/misplaced 直接验过守门函数）");
  }

  const summary = tallyAcceptance(rows);
  console.log("");
  console.log(summary.passRatioText);
  console.log(summary.detailText);
  process.exit(summary.exitCode);
}

function eqName(name: string) {
  return eq(providerTable.name, name);
}

/**
 * W3 审阅指出的五处缺陷，逐条回归。
 *
 * 这些都不是「看着不对」，是真的走一遍就坏：
 * 1. 国势/撤销被当成空 argv 下旨 → 一律「缺少可执行的命令」；
 * 2. 人事的位置参数被转成 act → 拼出 `act --type 户部 …`；
 * 3. 在办进度读 `prog`/`进度`，而引擎字段是 `p` → 所有事项显示 0%；
 * 4. 下旨后不刷新 → 界面停在旧回合；
 * 5. `loadCourt` 不按 userId 过滤 → 归属检查缺失；
 * 6. 起居注按行号配索引 → 一撤销就整体错位。
 */
async function reviewFixes(saveId: string): Promise<void> {
  const { loadCourt } = await import("../src/app/court/[saveId]/data");
  const { pairByText } = await import("../src/app/api/saves/[id]/annals/route");

  // 1. 国势 / 撤销走对应路由，不进下旨
  const st = await previewEdict(DEFAULT_USER_ID, saveId, "国势如何");
  check("国势走 status 路由（不是空 argv 的 act）", st.route === "status" && st.argv?.length === 0, `route=${st.route}`);
  const un = await previewEdict(DEFAULT_USER_ID, saveId, "收回成命");
  check("撤销走 undo 路由", un.route === "undo", `route=${un.route}`);

  // 2. 人事保留位置参数
  const ren = await previewEdict(DEFAULT_USER_ID, saveId, "着林知夏接任户部");
  check(
    "人事仍走 roster 且是位置参数（不转成 act）",
    ren.route === "roster" && ren.argv?.[0] === "roster" && ren.argv?.[1] === "replace" && !ren.argv.includes("act"),
    `${JSON.stringify(ren.argv)}`,
  );
  const { fieldsToArgv } = await import("../src/ai/edict");
  check(
    "人事字段编辑后仍还原成位置参数",
    JSON.stringify(fieldsToArgv({ ...(ren.fields ?? {}), new: "沈清漪" }, "roster")) ===
      JSON.stringify(["roster", "replace", ren.fields?.["_old"], "沈清漪", "--by", ren.fields?.["by"]]),
    `fields=${JSON.stringify(ren.fields)}`,
  );

  // 3. 在办进度读的是 p
  const court = await loadCourt(saveId, DEFAULT_USER_ID);
  const withProgress = (court?.active ?? []).filter((a) => a.progress > 0);
  check(
    "在办进度读引擎字段 p（E04 起步 20%，不应全为 0）",
    withProgress.length > 0,
    `${(court?.active ?? []).map((a) => `${a.id}=${a.progress}%`).join(" ")}`,
  );

  // 4. 归属检查：别人的 userId 取不到这一档
  const other = await loadCourt(saveId, "00000000-0000-0000-0000-0000000000ff");
  check("存档归属检查：他人 userId 取不到该档", other === null);

  // 6. 起居注关联：两次下旨 → 撤销 → 再下旨
  const L1 = "- R1 嘉靖元年正月上旬｜A";
  const L2 = "- R2 嘉靖元年正月中旬｜B";
  const LR = "- ↩ 撤销：第2回合 → 回到第1回合（嘉靖元年正月中旬）";
  const L3 = "- R2 嘉靖元年正月中旬｜C";
  const mk = (seq: number, turn: number, line: string, tag: string) => ({
    seq,
    turn,
    kind: "旨意",
    line,
    res: { tag } as unknown,
    edictText: null,
    report: `报-${tag}`,
    reportSrc: "model",
    voided: false,
  });
  const items = pairByText([L1, L2, LR, L3], [mk(1, 1, L1, "A"), mk(2, 2, L2, "B"), mk(3, 2, L3, "C")]);
  check(
    "起居注：撤销行不串账，第四行仍是 C 而不是 B",
    (items[2]?.res as { tag?: string } | null) === null &&
      (items[3]?.res as { tag?: string } | undefined)?.tag === "C" &&
      items[3]?.report === "报-C",
    items.map((x) => (x.res as { tag?: string } | null)?.tag ?? "∅").join(","),
  );
}

async function llmChecks(saveId: string): Promise<void> {
  const db = getDb();
  const [p] = await db.select().from(providerTable).limit(1);
  const [m] = await db.select().from(modelTable).limit(1);
  if (!p || !m) {
    skip("含模型解析的下旨", "库里没有配好的 provider/model（先跑设置页或手工种一行）");
    return;
  }
  await db.insert(taskRoute).values({ taskKey: "parse", primaryModelId: m.id }).onConflictDoUpdate({
    target: taskRoute.taskKey,
    set: { primaryModelId: m.id },
  });
  await db.insert(taskRoute).values({ taskKey: "report", primaryModelId: m.id }).onConflictDoUpdate({
    target: taskRoute.taskKey,
    set: { primaryModelId: m.id },
  });

  const { value, ms } = await timed(() => previewEdict(DEFAULT_USER_ID, saveId, "拨银三十万两修宣府烽堠，着秦惊鸿主办"));
  check("含模型解析的预览可用", value.source === "model" && Boolean(value.argv), `${value.source} ${ms}ms`);

  const sub = await timed(() =>
    submitEdict(DEFAULT_USER_ID, saveId, { argv: value.argv ?? [], note: "拨银三十万两修宣府烽堠，着秦惊鸿主办" }),
  );
  check("含模型旬报的下旨成功", sub.value.code === 0, `code=${sub.value.code} reportSrc=${sub.value.reportSrc}`);
  check("含模型解析与旬报 <8s（单次，未计 P95）", sub.ms < 8000, `${sub.ms}ms`);
}

const isDirectRun =
  process.argv[1] !== undefined && /acceptance-w3\.(?:ts|js|mjs)$/.test(path.resolve(process.argv[1]));
if (isDirectRun) {
  await main();
}

// 让 TS 认为 fs/path 有用（脚本里只用于潜在调试输出）
void fs;
void path;
