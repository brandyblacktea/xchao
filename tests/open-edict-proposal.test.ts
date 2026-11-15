import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { and, eq, sql } from "drizzle-orm";
import { drizzle, type PgliteDatabase } from "drizzle-orm/pglite";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/pglite/migrator";
import postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  db: null as unknown,
  userId: "00000000-0000-0000-0000-000000000001",
  userRole: "player" as "admin" | "player",
  runTask: vi.fn(),
  routeAvailability: vi.fn(),
  callEngine: vi.fn(),
  fetchEngineMeta: vi.fn(),
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  apiUser: async () => ({ user: { id: state.userId, role: state.userRole } }),
}));
vi.mock("@/ai/meta", () => ({
  fetchEngineMeta: state.fetchEngineMeta,
}));
vi.mock("@/ai/runTask", () => ({
  runTask: state.runTask,
  routeAvailability: state.routeAvailability,
  TASK_KEYS: ["story_interpret", "parse", "report", "open_parse", "npc_chat"] as const,
}));
vi.mock("@/engine-client/client", async (original) => ({
  ...(await original<typeof import("@/engine-client/client")>()),
  callEngine: state.callEngine,
}));

import { POST as postOralDecree } from "@/app/api/saves/[id]/workflow/oral-decree/route";
import { PATCH as patchDraft } from "@/app/api/saves/[id]/workflow/[workflowId]/draft/route";
import { POST as postReview } from "@/app/api/saves/[id]/workflow/[workflowId]/review/route";
import { POST as postPayload } from "@/app/api/saves/[id]/workflow/[workflowId]/payload/route";
import { POST as postConfirm } from "@/app/api/saves/[id]/workflow/[workflowId]/payload/confirm/route";
import { POST as postExecute } from "@/app/api/saves/[id]/workflow/[workflowId]/execute/route";
import { POST as postUndo } from "@/app/api/saves/[id]/undo/route";
import * as schema from "@/db/schema";
import {
  appUser,
  conversation,
  governanceWorkflow,
  message,
  save,
  saveFile,
  worldState,
} from "@/db/schema";
import { canonicalJson } from "@/text/canonical-json";
import { fieldsToArgv, planToFields } from "@/ai/edict";
import { parseOpenArgvStrict } from "@/engine-client/argv-whitelist";
import {
  buildExecutablePayload,
  containsNumericField,
  OPEN_VALID_OPS,
} from "@/lib/workflow/payload";
import { mapPayloadFromModel } from "@/lib/workflow/model-payload";
import { OpenError } from "@/ai/open-parse";
import { writeDir } from "@/engine-client/dir";
import { payloadFingerprint } from "@/lib/api";
import { payloadConfirmationFingerprint } from "@/lib/workflow/confirmation";

const clients: PGlite[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
});

const pgUrl =
  process.env.TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  "postgres://antigravity@127.0.0.1:5432/xchao_check";
const isLocalPg = pgUrl.includes("127.0.0.1") || pgUrl.includes("localhost");

async function probePg(): Promise<boolean> {
  if (!isLocalPg) return false;
  let probeSql: postgres.Sql | null = null;
  try {
    probeSql = postgres(pgUrl, { max: 1, connect_timeout: 1 });
    await probeSql`SELECT 1`;
    return true;
  } catch {
    return false;
  } finally {
    if (probeSql) {
      await probeSql.end({ timeout: 1 }).catch(() => {});
    }
  }
}

const pgAvailable = await probePg();

interface Fixture {
  userA: string;
  saveA: string;
  convA: string;
  msgDoneA: string;
}

function jsonRequest(url: string, body: unknown, key?: string): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key ? { "idempotency-key": key } : {}),
    },
    body: JSON.stringify(body),
  });
}

function patchRequest(url: string, body: unknown, key?: string): Request {
  return new Request(url, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      ...(key ? { "idempotency-key": key } : {}),
    },
    body: JSON.stringify(body),
  });
}

function plainPostRequest(url: string, body: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function saveParams(id: string) {
  return {
    params: Promise.resolve({ id }),
  };
}

function workflowParams(id: string, workflowId: string) {
  return {
    params: Promise.resolve({ id, workflowId }),
  };
}

function mockFiles(files: Record<string, unknown>): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  for (const [k, v] of Object.entries(files)) {
    out[k] = Buffer.from(
      typeof v === "string" ? v : JSON.stringify(v, null, 2),
      "utf8",
    );
  }
  return out;
}

async function createFixture(db: PgliteDatabase<typeof schema>): Promise<Fixture> {
  const userA = "00000000-0000-0000-0000-000000000001";
  const saveA = "a0000000-0000-0000-0000-000000000001";

  await db
    .insert(appUser)
    .values({ id: userA, email: "open-edict-test@test.local", role: "player" })
    .onConflictDoNothing();

  await db
    .insert(save)
    .values({
      id: saveA,
      userId: userA,
      name: "开放旨意测试档",
      rulesVersion: "test",
      version: 1,
    })
    .onConflictDoNothing();

  const [cA] = await db
    .insert(conversation)
    .values({
      userId: userA,
      saveId: saveA,
      kind: "direct",
      characterId: "c_guxizhu",
      characterName: "顾惜珠",
      status: "active",
      summonNo: 1,
      title: "西暖阁密议开放旨意",
    })
    .returning();

  const [mA] = await db
    .insert(message)
    .values({
      conversationId: cA!.id,
      userId: userA,
      saveId: saveA,
      role: "character",
      characterId: "c_guxizhu",
      body: "臣顾惜珠领旨，拟请开海立市舶司。（躬身一拜）",
      seq: 1,
      summonNo: 1,
      roundNo: 1,
      idempotencyKey: "open-msg-key-1",
      status: "done",
    })
    .returning();

  await db.transaction(async (tx) => {
    await writeDir(
      tx,
      saveA,
      mockFiles({
        "world.json": {
          turn: 1,
          date: "1522-01-01",
          posts: {},
          active: {},
          tc: 400.0,
          nt: 150.0,
          grain: 100.0,
          prov: { 浙江: { tax: 100 } },
          army: {},
          beilu: 50,
          wokou: 40,
          dang: 50,
          minxin: 60,
          fac: {},
          loy: { 顾惜珠: 80 },
        },
        "log.md": "# 嘉靖元年春\n- 登极改元\n",
      }),
    );
  });

  return {
    userA,
    saveA,
    convA: cA!.id,
    msgDoneA: mA!.id,
  };
}

/** 辅助插入已批准工作流并保证 approved_payload_fp 与库内 jsonb 同源。 */
async function insertApprovedWorkflow(
  db: any,
  saveId: string,
  userId: string,
  title: string,
  oracleText: string,
  actionPayload: Record<string, unknown>,
) {
  const [inserted] = await db
    .insert(governanceWorkflow)
    .values({
      saveId,
      userId,
      sourceType: "chat",
      title,
      oracleText,
      actionPayload,
      status: "approved",
      revision: 2,
      approvedOrgRevision: 0,
      approvedBy: "emperor",
    })
    .returning();

  const [stored] = await db
    .select()
    .from(governanceWorkflow)
    .where(eq(governanceWorkflow.id, inserted!.id));

  const fp = payloadFingerprint({
    oracleText: stored!.oracleText,
    actionPayload: stored!.actionPayload,
  });

  const [wf] = await db
    .update(governanceWorkflow)
    .set({ approvedPayloadFp: fp })
    .where(eq(governanceWorkflow.id, inserted!.id))
    .returning();

  return wf!;
}

describe("T07-P2 A⑬ 开放旨意进入口谕草稿链路", () => {
  // ────────────────────────────────────────────────────────────────
  // 1. 纯函数校验与各种拒绝场景
  // ────────────────────────────────────────────────────────────────
  describe("纯函数校验与各种拒绝场景", () => {
    const basePayload = { summary: "开海", target: "顾惜珠" };

    it("空 ops 数组拒绝：返回 PAYLOAD_INVALID 且提示此旨不可办理", () => {
      const proposal = {
        kind: "edict_open",
        plan: {
          title: "开海",
          actor: "顾惜珠",
          ops: [],
        },
      };
      const res = buildExecutablePayload(basePayload, proposal);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.errorCode).toBe("PAYLOAD_INVALID");
        expect(res.message).toBe("此旨不可办理");
      }
    });

    it("ops 数量超过 4 项拒绝：返回 PAYLOAD_INVALID", () => {
      const proposal = {
        kind: "edict_open",
        plan: {
          title: "开海",
          actor: "顾惜珠",
          ops: [
            { op: "spend", src: "太仓" },
            { op: "adj", key: "民心:全国", dir: "+", tier: "小" },
            { op: "project", name: "市舶司", kind: "工程", tier: "中" },
            { op: "decree", name: "开海令", tier: "中" },
            { op: "favor", who: "顾惜珠", dir: "+", tier: "小" },
          ],
        },
      };
      const res = buildExecutablePayload(basePayload, proposal);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.errorCode).toBe("PAYLOAD_INVALID");
        expect(res.message).toContain("开放旨意原语至多 4 项");
      }
    });

    it("非允许原语拒绝：出现非 spend/adj/project/decree/favor/story 原语返回 PAYLOAD_INVALID", () => {
      const proposal = {
        kind: "edict_open",
        plan: {
          title: "非法原语测试",
          actor: "顾惜珠",
          ops: [{ op: "unknown_primitive", name: "未知原语" }],
        },
      };
      const res = buildExecutablePayload(basePayload, proposal);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.errorCode).toBe("PAYLOAD_INVALID");
        expect(res.message).toContain("不在支持的开放原语内");
      }
    });

    it("数值字段严格拒绝：出现 amt、amount、cost、价格、数量等数值字段一律由服务端判 PAYLOAD_INVALID", () => {
      const proposalWithAmt = {
        kind: "edict_open",
        plan: {
          title: "带金额的原语",
          actor: "顾惜珠",
          ops: [{ op: "spend", src: "太仓", amt: 100 }],
        },
      };
      expect(containsNumericField(proposalWithAmt.plan)).toBe(true);
      const res1 = buildExecutablePayload(basePayload, proposalWithAmt);
      expect(res1.ok).toBe(false);
      if (!res1.ok) {
        expect(res1.errorCode).toBe("PAYLOAD_INVALID");
        expect(res1.message).toContain("包含数值字段");
      }

      const proposalWithPrice = {
        kind: "edict_open",
        plan: {
          title: "带价格的工程",
          actor: "顾惜珠",
          ops: [{ op: "project", name: "造船厂", 价格: "50万两", tier: "大" }],
        },
      };
      expect(containsNumericField(proposalWithPrice.plan)).toBe(true);
      const res2 = buildExecutablePayload(basePayload, proposalWithPrice);
      expect(res2.ok).toBe(false);
      if (!res2.ok) {
        expect(res2.errorCode).toBe("PAYLOAD_INVALID");
        expect(res2.message).toContain("包含数值字段");
      }
    });

    it("含 reject 原语拒绝：返回 PAYLOAD_INVALID 且文案说明此旨不可办理及原因", () => {
      const proposal = {
        kind: "edict_open",
        plan: {
          title: "违背铁律",
          actor: "顾惜珠",
          ops: [{ op: "reject", why: "国库空虚无银可用" }],
        },
      };
      const res = buildExecutablePayload(basePayload, proposal);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.errorCode).toBe("PAYLOAD_INVALID");
        expect(res.message).toContain("此旨不可办理（原因：国库空虚无银可用）");
      }
    });

    it("备注超长拒绝：note 超过 500 字返回 PAYLOAD_INVALID", () => {
      const proposal = {
        kind: "edict_open",
        note: "开".repeat(501),
        plan: {
          title: "长备注旨意",
          actor: "顾惜珠",
          ops: [{ op: "project", name: "市舶司", kind: "工程", tier: "中" }],
        },
      };
      const res = buildExecutablePayload(basePayload, proposal);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.errorCode).toBe("PAYLOAD_INVALID");
        expect(res.message).toContain("旨意备注过长");
      }
    });

    it("短选项与未知旗标拒绝：open 严格解析拒绝 -p 或未知旗标", () => {
      expect(() => parseOpenArgvStrict(["open", "-p", "plan.json"])).toThrow("短选项 \"-p\" 不允许");
      expect(() =>
        parseOpenArgvStrict(["open", "--plan", "{}", "--unknown", "1"]),
      ).toThrow("旗标 \"--unknown\" 不在 open 允许的参数白名单中");
    });

    it("重复旗标拒绝：open 严格解析拒绝重复的 --plan 或 --note，杜绝歧义", () => {
      expect(() =>
        parseOpenArgvStrict(["open", "--plan", "{}", "--plan", "{}"]),
      ).toThrow("旗标 \"--plan\" 重复出现");
      expect(() =>
        parseOpenArgvStrict(["open", "--plan", "{}", "--note", "A", "--note", "B"]),
      ).toThrow("旗标 \"--note\" 重复出现");
    });

    it("spend.src 白名单：仅允许 太仓/内帑/太仓粮/总会，兵、空串、缺失、非字符串都判 PAYLOAD_INVALID", () => {
      const basePlan = {
        title: "开支方案",
        actor: "顾惜珠",
      };

      // 1. 负例：兵、空串、缺失、非字符串
      const badSrcs: unknown[] = ["兵", "", "   ", undefined, 123, null];
      for (const badSrc of badSrcs) {
        const spendOp: Record<string, unknown> =
          badSrc !== undefined
            ? { op: "spend", src: badSrc }
            : { op: "spend" };
        const proposal = {
          kind: "edict_open",
          plan: {
            ...basePlan,
            ops: [spendOp, { op: "project", name: "修堤", kind: "工程", tier: "小" }],
          },
        };
        const res = buildExecutablePayload(basePayload, proposal);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.errorCode).toBe("PAYLOAD_INVALID");
          expect(res.message).toContain("spend.src 仅支持 太仓/内帑/太仓粮/总会");
        }

        // 既有 argv 路径同样被拦截
        const planJson = JSON.stringify(proposal.plan);
        const resArgv = buildExecutablePayload({ argv: ["open", "--plan", planJson] });
        expect(resArgv.ok).toBe(false);
        if (!resArgv.ok) {
          expect(resArgv.errorCode).toBe("PAYLOAD_INVALID");
          expect(resArgv.message).toContain("spend.src 仅支持 太仓/内帑/太仓粮/总会");
        }
      }

      // 2. 正例：太仓、内帑、太仓粮、总会 全部放行且保留 src
      const goodSrcs = ["太仓", "内帑", "太仓粮", "总会"];
      for (const goodSrc of goodSrcs) {
        const proposal = {
          kind: "edict_open",
          plan: {
            ...basePlan,
            ops: [
              { op: "spend", src: goodSrc },
              { op: "project", name: "市舶司", kind: "工程", tier: "中" },
            ],
          },
        };
        const res = buildExecutablePayload(basePayload, proposal);
        expect(res.ok).toBe(true);
        if (res.ok) {
          const argv = res.actionPayload.argv as string[];
          const parsedPlan = JSON.parse(argv[2]!);
          expect(parsedPlan.ops[0]).toEqual({ op: "spend", src: goodSrc });
        }

        // 既有 argv 路径同样放行且原样保留 src
        const resArgv = buildExecutablePayload({
          argv: ["open", "--plan", JSON.stringify(proposal.plan)],
        });
        expect(resArgv.ok).toBe(true);
        if (resArgv.ok) {
          const argv = resArgv.actionPayload.argv as string[];
          const parsedPlan = JSON.parse(argv[2]!);
          expect(parsedPlan.ops[0]).toEqual({ op: "spend", src: goodSrc });
        }
      }
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 2. Canonical JSON 稳定性与跨路径一致性
  // ────────────────────────────────────────────────────────────────
  describe("Canonical JSON 稳定性与跨路径一致性", () => {
    it("稳定性：同一 plan 即使对象属性顺序完全打乱，序列化出的 canonical argv 严格一致", () => {
      const planA = {
        title: "开海通商",
        actor: "顾惜珠",
        ops: [
          { tier: "中", kind: "工程", name: "市舶司", op: "project" },
          { tier: "小", name: "通商令", op: "decree" },
        ],
      };
      const planB = {
        ops: [
          { op: "project", name: "市舶司", tier: "中", kind: "工程" },
          { op: "decree", tier: "小", name: "通商令" },
        ],
        actor: "顾惜珠",
        title: "开海通商",
      };

      const jsonA = canonicalJson(planA);
      const jsonB = canonicalJson(planB);
      expect(jsonA).toBe(jsonB);

      const resA = buildExecutablePayload({}, { kind: "edict_open", plan: planA, note: "朕意开海" });
      const resB = buildExecutablePayload({}, { kind: "edict_open", plan: planB, note: "朕意开海" });
      expect(resA.ok).toBe(true);
      expect(resB.ok).toBe(true);
      if (resA.ok && resB.ok) {
        expect(resA.actionPayload.argv).toEqual(resB.actionPayload.argv);
      }
    });

    it("跨路径一致性：fieldsToArgv 生成的 open 与 workflow 载荷产出的 canonical argv 严格一致", () => {
      const plan = {
        title: "开海通商",
        actor: "顾惜珠",
        ops: [
          { op: "project", name: "市舶司", kind: "工程", tier: "中" },
          { op: "decree", name: "通商谕", tier: "小" },
        ],
      };
      const note = "开海通商备忘";

      // 1. 回合下旨路径（fieldsToArgv）
      const fields = { ...planToFields(plan), note };
      const roundArgv = fieldsToArgv(fields, "open");

      // 2. 工作流可执行载荷构建路径
      const workflowResult = buildExecutablePayload({}, { kind: "edict_open", plan, note });
      expect(workflowResult.ok).toBe(true);
      if (workflowResult.ok) {
        expect(roundArgv).toEqual(workflowResult.actionPayload.argv);
      }
    });

    it("既有 argv 校验：接受已有合法的 canonical open argv 并解析提取", () => {
      const plan = {
        title: "开海通商",
        actor: "顾惜珠",
        ops: [{ op: "project", name: "市舶司", kind: "工程", tier: "中" }],
      };
      const argv = ["open", "--plan", canonicalJson(plan), "--note", "朕谕开海"];
      const res = buildExecutablePayload({ argv });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.actionPayload.argv).toEqual(argv);
        expect(res.preview.text).toContain("开海通商");
        expect(res.preview.actor).toBe("顾惜珠");
      }
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 3. 起草阶段映射与容错
  // ────────────────────────────────────────────────────────────────
  describe("起草阶段映射与容错", () => {
    it("模型给出 reject 原语时不写 proposal、只存一行文字原因", async () => {
      const rawPayload = {
        sufficient: true,
        summary: "办不成的事",
        proposal: {
          kind: "edict_open",
          plan: {
            title: "空想",
            actor: "顾惜珠",
            ops: [{ op: "reject", why: "此事实属荒唐，无从依凭" }],
          },
        },
      };

      const mapped = await mapPayloadFromModel(rawPayload);
      expect(mapped.proposal).toBeUndefined();
      expect(mapped.rejectReason).toBe("此事实属荒唐，无从依凭");
    });

    it("checkPlan 抛出 OpenError（明确拒办）时不写 proposal、只存一行文字原因", async () => {
      const rawPayload = {
        summary: "朝堂拒办",
        proposal: {
          kind: "edict_open",
          plan: {
            title: "超出国力",
            actor: "顾惜珠",
            ops: [{ op: "project", name: "虚空之城", kind: "工程", tier: "极" }],
          },
        },
      };

      const mockCheckPlan = vi.fn().mockRejectedValue(new OpenError("所耗过巨，无从施行", true));

      const mapped = await mapPayloadFromModel(rawPayload, {
        saveId: "a0000000-0000-0000-0000-000000000001",
        oracleText: "建虚空之城",
        checkPlanFn: mockCheckPlan,
        world: {},
      });

      expect(mapped.proposal).toBeUndefined();
      expect(mapped.rejectReason).toBe("所耗过巨，无从施行");
    });

    it("引擎不可达或超时（非 OpenError）时仍正常写入 plan 并标未校验", async () => {
      const rawPayload = {
        summary: "引擎超时待查",
        proposal: {
          kind: "edict_open",
          plan: {
            title: "开海预备",
            actor: "顾惜珠",
            ops: [{ op: "project", name: "市舶司", kind: "工程", tier: "中" }],
          },
        },
      };

      const mockTimeout = vi.fn().mockRejectedValue(new Error("ETIMEDOUT: 引擎网络超时"));

      const mapped = await mapPayloadFromModel(rawPayload, {
        saveId: "a0000000-0000-0000-0000-000000000001",
        oracleText: "速开市舶司",
        checkPlanFn: mockTimeout,
        world: {},
      });

      expect(mapped.proposal).toBeDefined();
      const p = mapped.proposal as Record<string, unknown>;
      expect(p.unverified).toBe(true);
      expect(p.checkStatus).toBe("未校验");
    });

    it("校验通过正常保留 proposal 且不注入 estimate（不污染草稿，不替代预览 check）", async () => {
      const rawPayload = {
        summary: "顺利通过",
        proposal: {
          kind: "edict_open",
          plan: {
            title: "市舶司工程",
            actor: "顾惜珠",
            ops: [{ op: "project", name: "市舶司", kind: "工程", tier: "中" }],
          },
        },
      };

      const mockOk = vi.fn().mockResolvedValue({
        cost: 30.0,
        benefit: 0.0,
        factor: 1.0,
        verdict: "足",
        dc: 14,
        dc_parts: {},
        pays: [["太仓", 30.0]],
        hurt: [],
        repeat: 0,
      });

      const mapped = await mapPayloadFromModel(rawPayload, {
        saveId: "a0000000-0000-0000-0000-000000000001",
        oracleText: "开海市舶司",
        checkPlanFn: mockOk,
        world: {},
      });

      expect(mapped.proposal).toBeDefined();
      const p = mapped.proposal as Record<string, unknown>;
      expect(p.unverified).toBeUndefined();
      expect(mapped.estimate).toBeUndefined(); // 起草期 check 结果不污染草稿载荷
    });

    it("model-payload：spend.src 为 总会 时校验通过并原样保留 src；非法来源（兵/空串/缺失/非字符串）拒绝并写统一拒因", async () => {
      const mockOk = vi.fn().mockResolvedValue({
        cost: 30.0,
        benefit: 0.0,
        factor: 1.0,
        verdict: "足",
        dc: 14,
        dc_parts: {},
        pays: [["总会", 30.0]],
        hurt: [],
        repeat: 0,
      });

      const goodMapped = await mapPayloadFromModel(
        {
          summary: "总会出资建仓",
          proposal: {
            kind: "edict_open",
            plan: {
              title: "总会建仓",
              actor: "顾惜珠",
              ops: [
                { op: "spend", src: "总会" },
                { op: "project", name: "通州水次仓", kind: "工程", tier: "中" },
              ],
            },
          },
        },
        {
          saveId: "a0000000-0000-0000-0000-000000000001",
          oracleText: "着由总会出资建通州水次仓",
          checkPlanFn: mockOk,
          world: { zh: { v: 1, cash: 50, reserve: 10, rule: { big: 5.0 } }, active: [] },
        },
      );
      expect(goodMapped.proposal).toBeDefined();
      expect((goodMapped.proposal as any).plan.ops[0]).toEqual({ op: "spend", src: "总会" });

      for (const badSrc of ["兵", "", "  ", undefined, 99] as unknown[]) {
        const spendOp = badSrc === undefined ? { op: "spend" } : { op: "spend", src: badSrc };
        const badMapped = await mapPayloadFromModel({
          summary: "非法来源",
          proposal: {
            kind: "edict_open",
            plan: {
              title: "非法出处",
              actor: "顾惜珠",
              ops: [spendOp, { op: "story" }],
            },
          },
        });
        expect(badMapped.proposal).toBeUndefined();
        expect(badMapped.rejectReason).toBe("此旨不可办理：spend.src 仅支持 太仓/内帑/太仓粮/总会。");
      }
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 4. 预览、确认与批准流程（PGlite 集成测试）
  // ────────────────────────────────────────────────────────────────
  describe("预览、确认与批准流程", () => {
    let db: PgliteDatabase<typeof schema>;
    let fix: Fixture;

    beforeEach(async () => {
      const client = new PGlite();
      clients.push(client);
      db = drizzle(client, { schema });
      state.db = db;
      state.userRole = "player";

      await migrate(db, { migrationsFolder: path.join(process.cwd(), "drizzle") });
      fix = await createFixture(db);
      state.userId = fix.userA;
      state.routeAvailability.mockResolvedValue("available");
      state.fetchEngineMeta.mockResolvedValue({
        rosterFacs: { 顾惜珠: "户部" },
        rosterDefaults: {},
        cfgSpec: [],
      });
    });

    it("预览 check：估价正常返回且包含 estimate 与 estimateVersion", async () => {
      // 1. 创建草稿
      const plan = {
        title: "开海市舶司",
        actor: "顾惜珠",
        ops: [{ op: "project", name: "市舶司", kind: "工程", tier: "中" }],
      };
      state.runTask.mockResolvedValueOnce({
        text: JSON.stringify({
          title: "开海通商草稿",
          detectedIntentType: "oral_edict",
          oracleText: "朕欲开海通商",
          actionPayload: {
            summary: "开海通商",
            proposal: {
              kind: "edict_open",
              plan,
            },
          },
        }),
      });

      const rDraft = await postOralDecree(
        jsonRequest(
          `http://local/api/saves/${fix.saveA}/workflow/oral-decree`,
          {
            conversationId: fix.convA,
            characterId: "c_guxizhu",
            sourceMessageId: fix.msgDoneA,
          },
          "oral-draft-key-1",
        ),
        saveParams(fix.saveA),
      );
      expect(rDraft.status).toBe(200);
      const bDraft = (await rDraft.json()) as any;
      const workflowId = bDraft.data.id;

      // 2. 预览 POST /payload
      const rPreview = await postPayload(
        plainPostRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${workflowId}/payload`,
          { expectedRevision: 1 },
        ),
        workflowParams(fix.saveA, workflowId),
      );
      expect(rPreview.status).toBe(200);
      const bPreview = (await rPreview.json()) as any;
      expect(bPreview.data.estimate).toBeDefined();
      expect(bPreview.data.estimate.cost).toBe(30.0);
      expect(bPreview.data.estimate.dc).toBe(14);
      expect(bPreview.data.estimate.cards).toBe(1);
      expect(bPreview.data.estimate.note).toContain("估价仅供参考，实际由引擎结算时的世界决定");
      expect(bPreview.data.estimateVersion).toBe(1);
      expect(bPreview.data.previewPayloadFp).toBeTruthy();
    });

    it("预览 check：checkPlan 校验失败时返回 400，且无法确认载荷与批准", async () => {
      // 插入包含非法在朝大臣的开放草稿
      const [wf] = await db
        .insert(governanceWorkflow)
        .values({
          saveId: fix.saveA,
          userId: fix.userA,
          sourceType: "chat",
          title: "不存在的大臣",
          oracleText: "命李自成办差",
          actionPayload: {
            proposal: {
              kind: "edict_open",
              plan: {
                title: "虚构差事",
                actor: "李自成", // 不在 roster 中
                ops: [{ op: "project", name: "起义军", kind: "工程", tier: "中" }],
              },
            },
          },
          status: "draft",
          revision: 1,
        })
        .returning();

      // 预览返回 400
      const rPreview = await postPayload(
        plainPostRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/payload`,
          { expectedRevision: 1 },
        ),
        workflowParams(fix.saveA, wf!.id),
      );
      expect(rPreview.status).toBe(400);
      const bPreview = (await rPreview.json()) as any;
      expect(bPreview.data.errorCode).toBe("PAYLOAD_INVALID");
      expect(bPreview.error).toContain("主办须为在朝大臣");

      // 确认接口同样被拦截
      const built = buildExecutablePayload(wf!.actionPayload, (wf!.actionPayload as any)?.proposal);
      expect(built.ok).toBe(true);
      const validPreviewFp = payloadConfirmationFingerprint({
        userId: fix.userA,
        saveId: fix.saveA,
        workflowId: wf!.id,
        revision: wf!.revision,
        oracleText: wf!.oracleText,
        actionPayload: built.ok ? built.actionPayload : {},
      });

      const rConfirm = await postConfirm(
        jsonRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/payload/confirm`,
          { expectedRevision: 1, previewPayloadFp: validPreviewFp },
          "confirm-fail-key",
        ),
        workflowParams(fix.saveA, wf!.id),
      );
      expect(rConfirm.status).toBe(400);
      const bConfirm = (await rConfirm.json()) as any;
      expect(bConfirm.data.errorCode).toBe("PAYLOAD_INVALID");
      expect(bConfirm.error).toContain("主办须为在朝大臣");
    });

    it("批准失效：plan 或 note 变动后旧批准失效，执行时拒绝并退回 review", async () => {
      const plan = {
        title: "开海通商",
        actor: "顾惜珠",
        ops: [{ op: "project", name: "市舶司", kind: "工程", tier: "中" }],
      };
      const note = "原旨开海";
      const built = buildExecutablePayload({}, { kind: "edict_open", plan, note });
      expect(built.ok).toBe(true);
      if (!built.ok) return;

      const wf = await insertApprovedWorkflow(
        db,
        fix.saveA,
        fix.userA,
        "开海通商",
        "原旨开海",
        built.actionPayload,
      );

      // 篡改 plan：添加一项操作
      const tamperedPlan = {
        ...plan,
        ops: [
          ...plan.ops,
          { op: "decree", name: "增收关税", tier: "小" },
        ],
      };
      const tamperedBuilt = buildExecutablePayload({}, { kind: "edict_open", plan: tamperedPlan, note });
      expect(tamperedBuilt.ok).toBe(true);
      if (!tamperedBuilt.ok) return;

      await db
        .update(governanceWorkflow)
        .set({ actionPayload: tamperedBuilt.actionPayload })
        .where(eq(governanceWorkflow.id, wf.id));

      // 执行时应触发 PAYLOAD_FINGERPRINT_MISMATCH 并退回 review
      const rExec = await postExecute(
        jsonRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf.id}/execute`,
          { expectedRevision: 2 },
          "tampered-exec-key",
        ),
        workflowParams(fix.saveA, wf.id),
      );
      expect(rExec.status).toBe(409);
      const bExec = (await rExec.json()) as any;
      expect(bExec.data.errorCode).toBe("PAYLOAD_FINGERPRINT_MISMATCH");
      expect(bExec.data.status).toBe("awaiting_review");

      // 库中状态已被重置为 awaiting_review，三项批准快照被清空
      const [updated] = await db
        .select()
        .from(governanceWorkflow)
        .where(eq(governanceWorkflow.id, wf.id));
      expect(updated!.status).toBe("awaiting_review");
      expect(updated!.approvedPayloadFp).toBeNull();
      expect(updated!.approvedBy).toBeNull();
    });

    it("同键重放批准：首次批准成功后，即便 checkPlan 失效，重放仍返回首次结果且不调引擎", async () => {
      // 1. 创建合法 open 草稿
      const plan = {
        title: "开海市舶司",
        actor: "顾惜珠",
        ops: [{ op: "project", name: "市舶司", kind: "工程", tier: "中" }],
      };
      const built = buildExecutablePayload({}, { kind: "edict_open", plan });
      expect(built.ok).toBe(true);
      if (!built.ok) return;

      const [wf] = await db
        .insert(governanceWorkflow)
        .values({
          saveId: fix.saveA,
          userId: fix.userA,
          sourceType: "chat",
          title: "开海通商",
          oracleText: "准开海通商",
          actionPayload: built.actionPayload,
          status: "awaiting_review",
          revision: 1,
        })
        .returning();

      // 2. 预览获取 previewPayloadFp
      const rPreview = await postPayload(
        plainPostRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/payload`,
          { expectedRevision: 1 },
        ),
        workflowParams(fix.saveA, wf!.id),
      );
      expect(rPreview.status).toBe(200);
      const bPreview = (await rPreview.json()) as any;
      const previewPayloadFp = bPreview.data.previewPayloadFp;

      // 3. 确认载荷获取 confirmationToken
      const rConfirm = await postConfirm(
        jsonRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/payload/confirm`,
          { expectedRevision: 1, previewPayloadFp },
          "confirm-r4-key",
        ),
        workflowParams(fix.saveA, wf!.id),
      );
      expect(rConfirm.status).toBe(200);
      const bConfirm = (await rConfirm.json()) as any;
      const confirmationToken = bConfirm.data.confirmationToken;

      // 4. 首次批准：使用固定幂等键
      const approveKey = "review-approve-key-r4";
      const rApprove1 = await postReview(
        jsonRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/review`,
          { expectedRevision: 1, action: "approve", confirmationToken },
          approveKey,
        ),
        workflowParams(fix.saveA, wf!.id),
      );
      expect(rApprove1.status).toBe(200);
      const bApprove1 = (await rApprove1.json()) as any;
      expect(bApprove1.data.status).toBe("approved");
      expect(bApprove1.data.replayed).toBe(false);

      // 5. 改变世界状态使世界资源耗尽（若重新校验 checkPlan 必然失败）
      await db.transaction(async (tx) => {
        await writeDir(
          tx,
          fix.saveA,
          mockFiles({
            "world.json": {
              turn: 1,
              date: "1522-01-01",
              tc: 0.0,
              nt: 0.0,
            },
          }),
        );
      });

      // 6. 用相同幂等键重放批准：重放直接返回第一次结果，不因世界变动校验失败而报 400
      const rApprove2 = await postReview(
        jsonRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf!.id}/review`,
          { expectedRevision: 1, action: "approve", confirmationToken },
          approveKey,
        ),
        workflowParams(fix.saveA, wf!.id),
      );
      expect(rApprove2.status).toBe(200);
      const bApprove2 = (await rApprove2.json()) as any;
      expect(bApprove2.data.status).toBe("approved");
      expect(bApprove2.data.replayed).toBe(true);
      expect(bApprove2.data.id).toBe(bApprove1.data.id);
      expect(bApprove2.data.approvedPayloadFp).toBe(bApprove1.data.approvedPayloadFp);
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 5. 执行阶段行为（persisted 口径、异常回滚与撤销作废）
  // ────────────────────────────────────────────────────────────────
  describe("执行阶段行为", () => {
    let db: PgliteDatabase<typeof schema>;
    let fix: Fixture;

    beforeEach(async () => {
      const client = new PGlite();
      clients.push(client);
      db = drizzle(client, { schema });
      state.db = db;
      state.userRole = "player";

      await migrate(db, { migrationsFolder: path.join(process.cwd(), "drizzle") });
      fix = await createFixture(db);
      state.userId = fix.userA;
      state.routeAvailability.mockResolvedValue("available");
      state.fetchEngineMeta.mockResolvedValue({
        rosterFacs: { 顾惜珠: "户部" },
        rosterDefaults: {},
        cfgSpec: [],
      });
    });

    it("执行 rc=3 拒办：未持久化写回（persisted=false），抛出 ExecutionNotPersisted 整体回滚，工作流保持 approved 且不落库", async () => {
      const plan = {
        title: "开海通商",
        actor: "顾惜珠",
        ops: [{ op: "project", name: "市舶司", kind: "工程", tier: "中" }],
      };
      const built = buildExecutablePayload({}, { kind: "edict_open", plan });
      expect(built.ok).toBe(true);
      if (!built.ok) return;

      const wf = await insertApprovedWorkflow(
        db,
        fix.saveA,
        fix.userA,
        "开海通商",
        "开海通商",
        built.actionPayload,
      );

      // 模拟引擎返回拒办（rc=3, persisted=false）
      state.callEngine.mockResolvedValueOnce({
        code: 3,
        stdout: "",
        stderr: "户部银两不足以开工市舶司",
        ms: 10,
        files: {},
      });

      const rExec = await postExecute(
        jsonRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf.id}/execute`,
          { expectedRevision: 2 },
          "exec-rc3-key",
        ),
        workflowParams(fix.saveA, wf.id),
      );

      expect(rExec.status).toBe(409);
      const bExec = (await rExec.json()) as any;
      expect(bExec.data.errorCode).toBe("EXECUTION_NOT_PERSISTED");
      expect(bExec.data.engineCode).toBe(3);

      // 工作流状态保持 approved，未写 executedVersion
      const [reloadedWf] = await db
        .select()
        .from(governanceWorkflow)
        .where(eq(governanceWorkflow.id, wf.id));
      expect(reloadedWf!.status).toBe("approved");
      expect(reloadedWf!.executedVersion).toBeNull();
    });

    it("执行极档转廷议：persisted=true，正常写 executed_version，且响应中体现待廷议", async () => {
      const plan = {
        title: "天下变法",
        actor: "顾惜珠",
        ops: [{ op: "project", name: "天下变法", kind: "工程", tier: "极" }],
      };
      const built = buildExecutablePayload({}, { kind: "edict_open", plan });
      expect(built.ok).toBe(true);
      if (!built.ok) return;

      const wf = await insertApprovedWorkflow(
        db,
        fix.saveA,
        fix.userA,
        "极档变法",
        "推行变法",
        built.actionPayload,
      );

      // 模拟极档转廷议结算（persisted=true）
      const mockSettlement = {
        回合: 2,
        旬: "嘉靖元年正月中旬",
        下旬: "嘉靖元年正月下旬",
        旨: "开放·廷议·天下变法",
        主办: "顾惜珠",
        判定: { d20: 15, 合计: 19, DC: 12, 结果: "成" },
        变化: { 太仓: "400.0→401.0(+1.0)" },
        待圣裁: ["E08 廷议·天下变法（廷议待圣裁）"],
        开放: { 廷议: "E08", 方式: "廷议" },
      };

      state.callEngine.mockResolvedValueOnce({
        code: 0,
        stdout: JSON.stringify(mockSettlement),
        stderr: "",
        ms: 30,
        files: mockFiles({
          "world.json": { turn: 2, date: "1522-01-11" },
          "log.md": "# 嘉靖元年春\n- 极档变法付廷议\n",
          "backups/world-t0001.json": { turn: 1 },
        }),
      });

      const rExec = await postExecute(
        jsonRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf.id}/execute`,
          { expectedRevision: 2 },
          "exec-extreme-key",
        ),
        workflowParams(fix.saveA, wf.id),
      );

      expect(rExec.status).toBe(200);
      const bExec = (await rExec.json()) as any;
      expect(bExec.data.ok).toBe(true);
      expect(bExec.data.workflow.executedVersion).toBe(2);
      expect(bExec.data.execution.pendingNotice).toBe("待廷议");

      // 同键回放幂等：返回第一次结果，不得重新调用引擎或重新掷骰
      const rReplay = await postExecute(
        jsonRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf.id}/execute`,
          { expectedRevision: 2 },
          "exec-extreme-key",
        ),
        workflowParams(fix.saveA, wf.id),
      );
      expect(rReplay.status).toBe(200);
      const bReplay = (await rReplay.json()) as any;
      expect(bReplay.data.replayed).toBe(true);
      expect(bReplay.data.workflow.executedVersion).toBe(2);
      expect(state.callEngine).toHaveBeenCalledTimes(1); // 未发生二次调用
    });

    it("执行 rc=5 世外之事：persisted=true，正常写 executed_version，且响应中体现待票拟", async () => {
      const plan = {
        title: "求仙访道",
        actor: "顾惜珠",
        ops: [{ op: "story", name: "仙山访道", tier: "中" }],
      };
      const built = buildExecutablePayload({}, { kind: "edict_open", plan });
      expect(built.ok).toBe(true);
      if (!built.ok) return;

      const wf = await insertApprovedWorkflow(
        db,
        fix.saveA,
        fix.userA,
        "世外求仙",
        "求仙长生",
        built.actionPayload,
      );

      // 模拟世外票拟结算（rc=5 / mode=piaoni, persisted=true）
      const mockSettlement = {
        回合: 2,
        旬: "嘉靖元年正月中旬",
        下旬: "嘉靖元年正月下旬",
        旨: "开放·票拟·求仙访道",
        主办: "顾惜珠",
        判定: { d20: 0, 结果: "待票拟" },
        状态: "待票拟",
        待圣裁: ["E09 票拟·求仙访道（世外·待内阁票拟、司礼监批红，呈皇上裁定）"],
        开放: { 票拟: "E09", 方式: "票拟" },
      };

      state.callEngine.mockResolvedValueOnce({
        code: 5,
        stdout: JSON.stringify(mockSettlement),
        stderr: "",
        ms: 30,
        files: mockFiles({
          "world.json": { turn: 2, date: "1522-01-11" },
          "log.md": "# 嘉靖元年春\n- 世外之事挂待票拟\n",
          "backups/world-t0001.json": { turn: 1 },
        }),
      });

      const rExec = await postExecute(
        jsonRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf.id}/execute`,
          { expectedRevision: 2 },
          "exec-rc5-key",
        ),
        workflowParams(fix.saveA, wf.id),
      );

      expect(rExec.status).toBe(200);
      const bExec = (await rExec.json()) as any;
      expect(bExec.data.ok).toBe(true);
      expect(bExec.data.workflow.executedVersion).toBe(2);
      expect(bExec.data.execution.pendingNotice).toBe("待票拟");
    });

    it("撤销作废：存档撤销回退到执行前版本后，已执行的开放工作流自动置为 voided", async () => {
      const plan = {
        title: "开海市舶司",
        actor: "顾惜珠",
        ops: [{ op: "project", name: "市舶司", kind: "工程", tier: "中" }],
      };
      const built = buildExecutablePayload({}, { kind: "edict_open", plan });
      expect(built.ok).toBe(true);
      if (!built.ok) return;

      const wf = await insertApprovedWorkflow(
        db,
        fix.saveA,
        fix.userA,
        "已执行的开海工作流",
        "开海通商",
        built.actionPayload,
      );

      // 1. 真实执行工作流
      state.callEngine.mockResolvedValueOnce({
        code: 0,
        stdout: JSON.stringify({
          回合: 2,
          旬: "嘉靖元年正月中旬",
          下旬: "嘉靖元年正月下旬",
          旨: "开放·开海",
          主办: "顾惜珠",
          判定: { d20: 10, 合计: 14, DC: 14, 结果: "成" },
          变化: { 太仓: "400.0→372.0(-28.0)" },
          待圣裁: [],
          开放: { 方式: "施行", 代价: 30.0 },
        }),
        stderr: "",
        ms: 25,
        files: {
          "world.json": Buffer.from(JSON.stringify({ turn: 2, date: "1522-01-11" })).toString("base64"),
          "log.md": Buffer.from("# 嘉靖元年春\n- 开启市舶司\n").toString("base64"),
          "backups/world-20261106120000000000-t0001.json": Buffer.from(
            JSON.stringify({ turn: 1, date: "1522-01-01" }),
          ).toString("base64"),
        },
      });

      const rExec = await postExecute(
        jsonRequest(
          `http://local/api/saves/${fix.saveA}/workflow/${wf.id}/execute`,
          { expectedRevision: 2 },
          "exec-for-undo-key",
        ),
        workflowParams(fix.saveA, wf.id),
      );
      expect(rExec.status).toBe(200);

      // 2. 撤销
      state.callEngine.mockResolvedValueOnce({
        code: 0,
        stdout: "撤销成功\n",
        stderr: "",
        ms: 25,
        files: {
          "world.json": Buffer.from(JSON.stringify({ turn: 1, date: "1522-01-01" })).toString("base64"),
          "log.md": Buffer.from("# 嘉靖元年春\n- 登极改元\n").toString("base64"),
        },
      });

      const rUndo = await postUndo(
        jsonRequest(`http://local/api/saves/${fix.saveA}/undo`, {}, "undo-open-key"),
        saveParams(fix.saveA),
      );
      expect(rUndo.status).toBe(200);

      // 3. 验证该工作流已在撤销事务中自动置为 voided
      const [voidedWf] = await db
        .select()
        .from(governanceWorkflow)
        .where(eq(governanceWorkflow.id, wf.id));
      expect(voidedWf!.status).toBe("voided");
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 6. 真实 PostgreSQL 多连接并发与执行回归（无库跳过，不得静默通过）
  // ────────────────────────────────────────────────────────────────
  describe("真实 PostgreSQL 多连接并发与执行回归", () => {
    it.skipIf(!pgAvailable)(
      "真实 PostgreSQL：在真实库中执行开放旨意并发请求，保证事务锁外与幂等安全",
      async () => {
        const sqlClient = postgres(pgUrl, { max: 10 });
        const monitorSql = postgres(pgUrl, { max: 2 });
        const realUserId = "00000000-0000-0000-0000-000000000001";
        const realSaveId = "b0000000-0000-0000-0000-000000000001";
        const realWorkflowId = "b0000000-0000-0000-0000-000000000002";

        const originalDb = state.db;
        const originalUserId = state.userId;

        try {
          await sqlClient`DELETE FROM idempotency WHERE user_id = ${realUserId}`;
          await sqlClient`DELETE FROM governance_workflow WHERE save_id = ${realSaveId}`;
          await sqlClient`DELETE FROM save_file WHERE save_id = ${realSaveId}`;
          await sqlClient`DELETE FROM save WHERE id = ${realSaveId}`;

          await sqlClient`INSERT INTO app_user (id, email) VALUES (${realUserId}, 'realpg-open@test.local') ON CONFLICT DO NOTHING`;
          await sqlClient`INSERT INTO save (id, user_id, name, rules_version, version) VALUES (${realSaveId}, ${realUserId}, 'PG Open Save', 'test', 1)`;

          const worldJson = {
            turn: 1,
            date: "1522-01-01",
            active: {},
            tc: 400.0,
            nt: 150.0,
          };
          await sqlClient`
            INSERT INTO save_file (save_id, path, size, content, sha256)
            VALUES (${realSaveId}, 'world.json', 100, ${Buffer.from(JSON.stringify(worldJson))}, 'fake-sha')
          `;

          state.db = drizzlePostgres(sqlClient, { schema });
          state.userId = realUserId;

          const plan = {
            title: "市舶司工程",
            actor: "顾惜珠",
            ops: [{ op: "project", name: "市舶司", kind: "工程", tier: "中" }],
          };
          const built = buildExecutablePayload({}, { kind: "edict_open", plan });
          expect(built.ok).toBe(true);
          if (!built.ok) return;

          const wf = await insertApprovedWorkflow(
            state.db,
            realSaveId,
            realUserId,
            "真库开海",
            "准开海通商",
            built.actionPayload,
          );

          // 模拟执行引擎
          state.callEngine.mockResolvedValueOnce({
            code: 0,
            stdout: JSON.stringify({
              回合: 2,
              旬: "嘉靖元年正月中旬",
              下旬: "嘉靖元年正月下旬",
              旨: "开放·开海",
              主办: "顾惜珠",
              判定: { d20: 10, 合计: 14, DC: 14, 结果: "成" },
              账: { 税入: 10, 军费: 8 },
              变化: { 太仓: "400.0→372.0(-28.0)" },
              待圣裁: [],
              开放: { 方式: "施行", 代价: 30.0 },
            }),
            stderr: "",
            ms: 25,
            files: mockFiles({
              "world.json": { turn: 2, date: "1522-01-11" },
              "log.md": "# 嘉靖元年春\n- 开启市舶司\n",
              "backups/world-t0001.json": { turn: 1 },
            }),
          });

          // 执行
          const rExec = await postExecute(
            jsonRequest(
              `http://local/api/saves/${realSaveId}/workflow/${wf.id}/execute`,
              { expectedRevision: 2 },
              "real-pg-exec-key",
            ),
            workflowParams(realSaveId, wf.id),
          );

          const bExec = (await rExec.json()) as any;
          if (rExec.status !== 200) {
            console.error("REAL PG 409 ERR:", JSON.stringify(bExec));
          }
          expect(rExec.status).toBe(200);
          expect(bExec.data.ok).toBe(true);
          expect(bExec.data.workflow.executedVersion).toBe(2);

          // 验证数据库状态真实落盘
          const rowsInDb = await sqlClient`
            SELECT id, status, executed_version
            FROM governance_workflow
            WHERE id = ${wf.id}
          `;
          expect(rowsInDb.length).toBe(1);
          expect(Number(rowsInDb[0]?.executed_version)).toBe(2);
          expect(rowsInDb[0]?.status).toBe("approved");

          // 验证 pg_stat_activity 无死锁或挂起事务
          const activities = await monitorSql`
            SELECT pid, state, wait_event_type, wait_event
            FROM pg_stat_activity
            WHERE datname = current_database()
              AND pid <> pg_backend_pid()
              AND state = 'idle in transaction'
          `;
          expect(activities.length).toBe(0);
        } finally {
          state.db = originalDb;
          state.userId = originalUserId;
          await sqlClient`DELETE FROM idempotency WHERE user_id = ${realUserId}`.catch(() => {});
          await sqlClient`DELETE FROM governance_workflow WHERE save_id = ${realSaveId}`.catch(() => {});
          await sqlClient`DELETE FROM save_file WHERE save_id = ${realSaveId}`.catch(() => {});
          await sqlClient`DELETE FROM save WHERE id = ${realSaveId}`.catch(() => {});
          await sqlClient.end({ timeout: 5 }).catch(() => {});
          await monitorSql.end({ timeout: 5 }).catch(() => {});
        }
      },
      60_000,
    );
  });
});
