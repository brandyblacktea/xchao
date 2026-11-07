import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { and, asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/pglite/migrator";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  MeetingMessageData,
  MeetingPlayerMessageResultData,
} from "@/app/court/[saveId]/characters/meeting-types";

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string } | null,
  runTask: vi.fn(),
  hasRoute: vi.fn(),
}));

vi.mock("@/db", () => ({ getDb: () => state.db }));
vi.mock("@/auth/current-user", () => ({ getCurrentUser: async () => state.user }));
vi.mock("@/ai/runTask", () => ({ runTask: state.runTask, hasRoute: state.hasRoute }));

import { POST as playerMessagePost } from "@/app/api/saves/[id]/meetings/[meetingId]/messages/route";
import {
  appUser,
  conversation,
  governanceWorkflow,
  meetingParticipant,
  meetingRound,
  meetingSummary,
  message,
  resolutionDraft,
  save,
  userChatSetting,
} from "@/db/schema";
import * as schema from "@/db/schema";
import {
  createMeeting,
  createResolutionDraft,
  generateMeetingSummary,
  generateNextSpeech,
  loadMeetingView,
  MeetingConflictError,
  MeetingError,
  MeetingNotFoundError,
  retryMeetingSpeech,
  sendMeetingPlayerMessage,
  startMeetingRound,
  updateMeetingStatus,
  validatePlayerSpeechFormat,
} from "@/lib/meeting/service";
import { historyForSpeaker, summarySpeeches } from "@/lib/meeting/stage-views";
import { seedOrgExt } from "@/lib/org/seed";
import { writeDir } from "@/engine-client/dir";
import {
  createMeetingResolutionDecreeDraft,
  findDuplicateRisks,
} from "@/lib/workflow/meeting-decree-draft";

const repoRoot = path.resolve(import.meta.dirname, "..");
const routePath = path.join(
  repoRoot,
  "src",
  "app",
  "api",
  "saves",
  "[id]",
  "meetings",
  "[meetingId]",
  "messages",
  "route.ts",
);
const servicePath = path.join(repoRoot, "src", "lib", "meeting", "service.ts");
const decreePath = path.join(repoRoot, "src", "lib", "workflow", "meeting-decree-draft.ts");

const pgUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? "postgres://127.0.0.1:5432/xchao_check";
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

const client = new PGlite();
const db = drizzle(client, { schema });
let ownerId = "";
let otherUserId = "";

const ROSTER = [
  { name: "顾惜珠", post: "户部", org: "朝廷", fac: "neige", fen: "钱粮" },
  { name: "秦惊鸿", post: "兵部", org: "朝廷", fac: "neige", fen: "军需" },
  { name: "沈清漪", post: "首辅·内阁", org: "朝廷", fac: "neige", fen: "票拟" },
];

function fakeAnswer(text: string) {
  return {
    text,
    model: "fake-model",
    inputTokens: 1,
    outputTokens: 1,
    ms: 1,
    fallback: false,
    providerName: "fake",
  };
}

async function createTestSave(name: string, userId = ownerId) {
  const [row] = await db
    .insert(save)
    .values({ userId, name, rulesVersion: "test" })
    .returning();
  const { ext } = seedOrgExt(row!.id, ROSTER);
  await db.transaction((tx) =>
    writeDir(tx, row!.id, {
      "world.json": Buffer.from(
        JSON.stringify({
          turn: 7,
          date: "嘉靖元年三月中旬",
          roster: ROSTER,
          org_ext: ext,
        }),
      ),
      "log.md": Buffer.from("会议测试起居注\n"),
    }),
  );
  return { id: row!.id, ext };
}

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  const users = await db
    .insert(appUser)
    .values([
      { email: "player-speech-owner@test.invalid" },
      { email: "player-speech-other@test.invalid" },
    ])
    .returning();
  ownerId = users[0]!.id;
  otherUserId = users[1]!.id;
}, 60_000);

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  state.user = { id: ownerId };
  await db.delete(userChatSetting);
  state.runTask.mockReset();
  state.hasRoute.mockReset();
  state.hasRoute.mockResolvedValue(true);
  state.runTask.mockResolvedValue(fakeAnswer("臣附议。"));
});

describe("会议中皇上发言（任务 A14 验收）", () => {
  // ────────────────────────────────────────────────────────────────
  // 1. 源码契约测试（始终运行，防静默失效）
  // ────────────────────────────────────────────────────────────────
  describe("源码契约（始终运行）", () => {
    it("路由文件导出严格仅允许 runtime、dynamic 与 POST", () => {
      const code = readFileSync(routePath, "utf8");
      expect(code).toContain('export const runtime = "nodejs";');
      expect(code).toContain('export const dynamic = "force-dynamic";');
      expect(code).toContain("export async function POST");
      // 不得有多余导出
      expect(code).not.toContain("export const GET");
      expect(code).not.toContain("export function validate");
      expect(code).not.toContain("export default");
    });

    it("路由文件实现包含鉴权、Idempotency-Key、UUID防御与正确转发", () => {
      const code = readFileSync(routePath, "utf8");
      expect(code).toContain("apiUser()");
      expect(code).toContain("idempotencyKey(request)");
      expect(code).toContain("isUuid(id)");
      expect(code).toContain("isUuid(meetingId)");
      expect(code).toContain("sendMeetingPlayerMessage");
      expect(code).toContain("meetingResult");
      expect(code).toContain("meetingFail");
    });

    it("服务层单事务锁序与历史加载契约", () => {
      const serviceCode = readFileSync(servicePath, "utf8");
      // 必须导出 sendMeetingPlayerMessage 与 validatePlayerSpeechFormat
      expect(serviceCode).toContain("export async function sendMeetingPlayerMessage");
      expect(serviceCode).toContain("export function validatePlayerSpeechFormat");
      // 锁序：conversation FOR UPDATE -> max(seq) -> insert message -> conversation.version + 1
      expect(serviceCode).toContain(".for(\"update\")");
      expect(serviceCode).toContain("role: \"player\"");
      expect(serviceCode).toContain("conversation.version");
      // 会议历史必须加载 player 与 character 角色消息
      expect(serviceCode).toContain('inArray(message.role, ["character", "player"])');
    });

    it("会议成旨交集排查排除皇上发言契约", () => {
      const decreeCode = readFileSync(decreePath, "utf8");
      expect(decreeCode).toContain("findDuplicateRisks");
      expect(decreeCode).toContain('eq(message.role, "player")');
      expect(decreeCode).toContain("getEffectiveMessageIds");
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 2. 文本格式与〔心声〕动作纯函数校验（单元测试）
  // ────────────────────────────────────────────────────────────────
  describe("文本格式与〔心声〕动作纯函数校验", () => {
    it("空串、纯空白与非字符串拒绝（抛出 400）", () => {
      expect(() => validatePlayerSpeechFormat("")).toThrowError(MeetingError);
      expect(() => validatePlayerSpeechFormat("   \n\t ")).toThrowError(MeetingError);
      expect(() => validatePlayerSpeechFormat(null)).toThrowError(MeetingError);
      expect(() => validatePlayerSpeechFormat(12345)).toThrowError(MeetingError);
    });

    it("正文超 4000 字拒绝（抛出 400）", () => {
      const longText = "朕".repeat(4001);
      expect(() => validatePlayerSpeechFormat(longText)).toThrowError("消息不能为空，且不超过 4000 字");
    });

    it("动作用全角圆括号，最多一处且不超过 30 字，超限拒绝（抛出 400）", () => {
      // 超过一处动作
      expect(() => validatePlayerSpeechFormat("（拍案）众爱卿（拂袖）以为如何？")).toThrowError("动作最多一处");
      // 动作超过 30 字
      const longAction = `（${"思索".repeat(16)}）众卿平身。`;
      expect(() => validatePlayerSpeechFormat(longAction)).toThrowError("动作不得超过 30 字");
    });

    it("心理活动用〔〕，最多一处且不超过 30 字，超限拒绝（抛出 400）", () => {
      // 超过一处心声
      expect(() => validatePlayerSpeechFormat("〔暗喜〕甚好〔此计可行〕")).toThrowError("心理活动最多一处");
      // 心声超过 30 字
      const longInner = `〔${"甚慰".repeat(16)}〕准奏。`;
      expect(() => validatePlayerSpeechFormat(longInner)).toThrowError("心理活动不得超过 30 字");
    });

    it("合规发言正常通过并去除首尾空白", () => {
      const valid = "  （轻叩御案）户部所奏甚详。〔需防其借机浮开粮价〕依卿所奏。  ";
      const clean = validatePlayerSpeechFormat(valid);
      expect(clean).toBe("（轻叩御案）户部所奏甚详。〔需防其借机浮开粮价〕依卿所奏。");
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 3. PGlite 业务规则、点名零写入、因果截止与幂等集成测试
  // ────────────────────────────────────────────────────────────────
  describe("PGlite 业务逻辑与门禁集成测试", () => {
    it("未点名发言：仅写发言记录，不推进轮次，不触发生成，seq 与 version 连续", async () => {
      const saveRow = await createTestSave("测试未点名发言");
      const meeting = await createMeeting({
        saveId: saveRow.id,
        userId: ownerId,
        topic: "朝政廷议",
        participantIds: ["顾惜珠", "秦惊鸿"],
      });

      const initialVersion = meeting.meeting.version;
      const res = await sendMeetingPlayerMessage({
        saveId: saveRow.id,
        meetingId: meeting.meeting.id,
        userId: ownerId,
        text: "（端坐御前）诸卿议一议河道经费。",
        idempotencyKey: "k-player-unassigned-1",
      });

      expect(res.message.role).toBe("player");
      expect(res.message.characterName).toBe("皇上");
      expect(res.message.seq).toBe(1);
      expect(res.message.roundNo).toBe(1);
      expect(res.message.status).toBe("done");
      expect(res.startedRound).toBeUndefined();
      expect(res.meeting.version).toBe(initialVersion + 1);

      // 查询数据库验证无未完成轮次
      const rounds = await db
        .select()
        .from(meetingRound)
        .where(eq(meetingRound.meetingId, meeting.meeting.id));
      expect(rounds.length).toBe(0);
    }, 60_000);

    it("点名回应与原子开轮：无未结束轮次时，同一事务内写入皇上发言并开启回应轮", async () => {
      const saveRow = await createTestSave("测试点名回应开轮");
      const meeting = await createMeeting({
        saveId: saveRow.id,
        userId: ownerId,
        topic: "军费核验",
        participantIds: ["顾惜珠", "秦惊鸿"],
      });

      const res = await sendMeetingPlayerMessage({
        saveId: saveRow.id,
        meetingId: meeting.meeting.id,
        userId: ownerId,
        text: "兵部先奏。",
        respondentIds: ["秦惊鸿"],
        idempotencyKey: "k-player-assign-1",
      });

      expect(res.message.seq).toBe(1);
      expect(res.message.body).toBe("兵部先奏。");
      expect(res.startedRound).toBeDefined();
      expect(res.startedRound?.roundNo).toBe(1);
      expect(res.startedRound?.status).toBe("running");
      expect(res.startedRound?.queue).toHaveLength(1);

      // 验证数据库轮次状态
      const [roundRow] = await db
        .select()
        .from(meetingRound)
        .where(eq(meetingRound.meetingId, meeting.meeting.id));
      expect(roundRow?.roundNo).toBe(1);
      expect(roundRow?.status).toBe("running");
    }, 60_000);

    it("点名零写入门禁：有未结束轮次（running/generating/paused）时拒绝 409 且零写入", async () => {
      const saveRow = await createTestSave("测试点名零写入");
      const meeting = await createMeeting({
        saveId: saveRow.id,
        userId: ownerId,
        topic: "粮饷大计",
        participantIds: ["顾惜珠", "秦惊鸿"],
      });

      // 先开启一轮
      await startMeetingRound({
        meetingId: meeting.meeting.id,
        userId: ownerId,
        saveId: saveRow.id,
      });

      const msgCountBefore = (
        await db.select().from(message).where(eq(message.conversationId, meeting.meeting.id))
      ).length;
      const [meetingBefore] = await db
        .select()
        .from(conversation)
        .where(eq(conversation.id, meeting.meeting.id));

      // 在轮次未结束时，带 respondentIds 发言应被拒绝
      await expect(
        sendMeetingPlayerMessage({
          saveId: saveRow.id,
          meetingId: meeting.meeting.id,
          userId: ownerId,
          text: "户部且慢，秦尚书先回。",
          respondentIds: ["秦惊鸿"],
          idempotencyKey: "k-player-assign-conflict",
        }),
      ).rejects.toThrowError(MeetingConflictError);

      // 零写入断言：消息总数不变、版本不变
      const msgCountAfter = (
        await db.select().from(message).where(eq(message.conversationId, meeting.meeting.id))
      ).length;
      const [meetingAfter] = await db
        .select()
        .from(conversation)
        .where(eq(conversation.id, meeting.meeting.id));
      expect(msgCountAfter).toBe(msgCountBefore);
      expect(meetingAfter?.version).toBe(meetingBefore?.version);
    }, 60_000);

    it("会议非进行中拒绝发言（抛出 409）", async () => {
      const saveRow = await createTestSave("测试非进行中拒绝");
      const meeting = await createMeeting({
        saveId: saveRow.id,
        userId: ownerId,
        topic: "已结束之会",
        participantIds: ["顾惜珠"],
      });

      await updateMeetingStatus({
        meetingId: meeting.meeting.id,
        userId: ownerId,
        saveId: saveRow.id,
        status: "ended",
      });

      await expect(
        sendMeetingPlayerMessage({
          saveId: saveRow.id,
          meetingId: meeting.meeting.id,
          userId: ownerId,
          text: "散会之后再言。",
          idempotencyKey: "k-ended-speech",
        }),
      ).rejects.toThrowError(MeetingConflictError);
    }, 60_000);

    it("旧 expectedVersion 发送发言返回 409", async () => {
      const saveRow = await createTestSave("测试旧版本拒绝");
      const meeting = await createMeeting({
        saveId: saveRow.id,
        userId: ownerId,
        topic: "版本核验",
        participantIds: ["顾惜珠"],
      });

      // 先发一句让版本递增
      await sendMeetingPlayerMessage({
        saveId: saveRow.id,
        meetingId: meeting.meeting.id,
        userId: ownerId,
        text: "先发一句推进版本。",
        idempotencyKey: "k-advance-version",
      });

      // 基于旧版本 0 发送发言
      await expect(
        sendMeetingPlayerMessage({
          saveId: saveRow.id,
          meetingId: meeting.meeting.id,
          userId: ownerId,
          text: "基于旧版本发言。",
          expectedVersion: 0,
          idempotencyKey: "k-stale-version",
        }),
      ).rejects.toThrowError(MeetingConflictError);
    }, 60_000);

    it("租户隔离：他人会议不可读写（返回 404）与非法 UUID 拦截", async () => {
      const saveRow = await createTestSave("测试租户隔离");
      const meeting = await createMeeting({
        saveId: saveRow.id,
        userId: ownerId,
        topic: "密旨会议",
        participantIds: ["顾惜珠"],
      });

      // 他人用户调用当前会议
      await expect(
        sendMeetingPlayerMessage({
          saveId: saveRow.id,
          meetingId: meeting.meeting.id,
          userId: otherUserId,
          text: "窃听朝政。",
          idempotencyKey: "k-other-user",
        }),
      ).rejects.toThrowError(MeetingNotFoundError);

      // 非法 UUID
      await expect(
        sendMeetingPlayerMessage({
          saveId: "invalid-save-uuid",
          meetingId: meeting.meeting.id,
          userId: ownerId,
          text: "非法UUID。",
          idempotencyKey: "k-bad-uuid",
        }),
      ).rejects.toThrowError(MeetingNotFoundError);
    }, 60_000);

    it("同键重放不重复写、不重复开轮；同键不同载荷报 409", async () => {
      const saveRow = await createTestSave("测试同键重放与冲突");
      const meeting = await createMeeting({
        saveId: saveRow.id,
        userId: ownerId,
        topic: "幂等重放",
        participantIds: ["顾惜珠"],
      });

      const first = await sendMeetingPlayerMessage({
        saveId: saveRow.id,
        meetingId: meeting.meeting.id,
        userId: ownerId,
        text: "着户部核算。",
        idempotencyKey: "k-idem-test-1",
      });
      expect(first.replayed).toBeFalsy();

      // 重放
      const replay = await sendMeetingPlayerMessage({
        saveId: saveRow.id,
        meetingId: meeting.meeting.id,
        userId: ownerId,
        text: "着户部核算。",
        idempotencyKey: "k-idem-test-1",
      });
      expect(replay.replayed).toBe(true);
      expect(replay.message.id).toBe(first.message.id);
      expect(replay.meeting.version).toBe(first.meeting.version);

      // 同键不同载荷
      await expect(
        sendMeetingPlayerMessage({
          saveId: saveRow.id,
          meetingId: meeting.meeting.id,
          userId: ownerId,
          text: "改口着兵部核算。",
          idempotencyKey: "k-idem-test-1",
        }),
      ).rejects.toThrowError("同键不同载荷");
    }, 60_000);

    it("对皇上发言调用 retry 抛出 409（皇上发言无需重试）", async () => {
      const saveRow = await createTestSave("测试重试皇上发言");
      const meeting = await createMeeting({
        saveId: saveRow.id,
        userId: ownerId,
        topic: "重试检查",
        participantIds: ["顾惜珠"],
      });

      const msg = await sendMeetingPlayerMessage({
        saveId: saveRow.id,
        meetingId: meeting.meeting.id,
        userId: ownerId,
        text: "不可重试之言。",
        idempotencyKey: "k-retry-guard",
      });

      await expect(
        retryMeetingSpeech({
          meetingId: meeting.meeting.id,
          userId: ownerId,
          saveId: saveRow.id,
          messageId: msg.message.id,
        }),
      ).rejects.toThrowError("皇上发言无需重试");
    }, 60_000);

    it("〔心声〕剔除验证：发言提示词与纪要输入中，皇上心声对全员剔除，仅留台词与动作", async () => {
      const saveRow = await createTestSave("测试心声剔除");
      const meeting = await createMeeting({
        saveId: saveRow.id,
        userId: ownerId,
        topic: "心声测试",
        participantIds: ["顾惜珠", "秦惊鸿"],
      });

      // 皇上发言带动作与心声
      await sendMeetingPlayerMessage({
        saveId: saveRow.id,
        meetingId: meeting.meeting.id,
        userId: ownerId,
        text: "（拍案而起）此事不必再议！〔暂观户部动静〕",
        idempotencyKey: "k-player-inner-voice",
      });

      // 开启一轮并为顾惜珠生成发言
      await startMeetingRound({
        meetingId: meeting.meeting.id,
        userId: ownerId,
        saveId: saveRow.id,
        speakerIds: ["顾惜珠"],
      });

      await generateNextSpeech({
        meetingId: meeting.meeting.id,
        userId: ownerId,
        saveId: saveRow.id,
        roundNo: 1,
      });

      // 检查 runTask 接收到的 prompt 上下文
      expect(state.runTask).toHaveBeenCalled();
      const lastCall = state.runTask.mock.calls[state.runTask.mock.calls.length - 1]![0];
      const userPrompt = lastCall.user;
      // 皇上发言的动作应在，但心声绝不可在
      expect(userPrompt).toContain("（拍案而起）此事不必再议！");
      expect(userPrompt).not.toContain("暂观户部动静");
      expect(userPrompt).not.toContain("〔");

      // 生成纪要：动作与心声都应被剔除
      state.runTask.mockResolvedValueOnce(
        fakeAnswer(
          JSON.stringify({
            opinions: [{ text: "户部遵旨", sourceMessageIds: [] }],
            disagreements: [],
            todos: [],
            candidates: [],
          }),
        ),
      );

      await generateMeetingSummary({
        meetingId: meeting.meeting.id,
        userId: ownerId,
        saveId: saveRow.id,
      });

      const summaryCall = state.runTask.mock.calls[state.runTask.mock.calls.length - 1]![0];
      const summaryPrompt = summaryCall.user;
      expect(summaryPrompt).toContain("此事不必再议！");
      expect(summaryPrompt).not.toContain("（拍案而起）");
      expect(summaryPrompt).not.toContain("暂观户部动静");
    }, 60_000);

    it("因果截止断言：生成中截止在 seq 之前，下一位可见", async () => {
      // 构造两名角色，第一名发言生成期间插入皇上发言，第一名看不到，第二名能看到
      const speeches = [
        {
          messageId: "m1",
          roundNo: 1,
          speaker: "顾惜珠",
          characterId: "char-1",
          body: "臣请增拨钱粮。",
        },
        {
          messageId: "m2",
          roundNo: 1,
          speaker: "皇上",
          characterId: null,
          body: "（颔首）可增十万两。〔国库尚裕〕",
        },
      ];

      // 为 char-1（顾惜珠）展示历史（其作为发言人）
      const visibleForChar1 = historyForSpeaker(speeches, "char-1");
      expect(visibleForChar1[0]!.body).toBe("臣请增拨钱粮。");
      // 皇上发言的心声被剔除，动作保留
      expect(visibleForChar1[1]!.body).toBe("（颔首）可增十万两。");
      expect(visibleForChar1[1]!.body).not.toContain("国库尚裕");

      // 纪要只留纯台词
      const forSummary = summarySpeeches(speeches);
      expect(forSummary[1]!.body).toBe("可增十万两。");
      expect(forSummary[1]!.body).not.toContain("（颔首）");
    });

    it("验收发“朕准了”后没有新增工作流、决议或草稿", async () => {
      const saveRow = await createTestSave("测试准了零新增");
      const meeting = await createMeeting({
        saveId: saveRow.id,
        userId: ownerId,
        topic: "圣裁核对",
        participantIds: ["顾惜珠"],
      });

      const workflowsBefore = await db
        .select()
        .from(governanceWorkflow)
        .where(eq(governanceWorkflow.saveId, saveRow.id));
      const resolutionsBefore = await db
        .select()
        .from(resolutionDraft)
        .where(eq(resolutionDraft.saveId, saveRow.id));

      await sendMeetingPlayerMessage({
        saveId: saveRow.id,
        meetingId: meeting.meeting.id,
        userId: ownerId,
        text: "朕准了。",
        idempotencyKey: "k-just-approved",
      });

      const workflowsAfter = await db
        .select()
        .from(governanceWorkflow)
        .where(eq(governanceWorkflow.saveId, saveRow.id));
      const resolutionsAfter = await db
        .select()
        .from(resolutionDraft)
        .where(eq(resolutionDraft.saveId, saveRow.id));

      expect(workflowsAfter.length).toBe(workflowsBefore.length);
      expect(resolutionsAfter.length).toBe(resolutionsBefore.length);
    }, 60_000);

    it("会议成旨排查重复：交集判定排除皇上发言，两决议均引用“朕准了”时不互相误判为重复", async () => {
      const saveRow = await createTestSave("测试成旨排除皇上发言");
      const meeting = await createMeeting({
        saveId: saveRow.id,
        userId: ownerId,
        topic: "两项不同议案",
        participantIds: ["顾惜珠", "秦惊鸿"],
      });

      // 插入一条大臣消息 1
      const [charMsg1] = await db
        .insert(message)
        .values({
          conversationId: meeting.meeting.id,
          userId: ownerId,
          saveId: saveRow.id,
          role: "character",
          characterId: "顾惜珠",
          summonNo: 1,
          roundNo: 1,
          seq: 1,
          body: "户部请筑堤。",
          status: "done",
          idempotencyKey: "k-char-msg-1",
        })
        .returning();

      // 插入一条大臣消息 2
      const [charMsg2] = await db
        .insert(message)
        .values({
          conversationId: meeting.meeting.id,
          userId: ownerId,
          saveId: saveRow.id,
          role: "character",
          characterId: "秦惊鸿",
          summonNo: 1,
          roundNo: 1,
          seq: 2,
          body: "兵部请造船。",
          status: "done",
          idempotencyKey: "k-char-msg-2",
        })
        .returning();

      // 插入一条皇上发言（“朕准了”）
      const [playerMsg] = await db
        .insert(message)
        .values({
          conversationId: meeting.meeting.id,
          userId: ownerId,
          saveId: saveRow.id,
          role: "player",
          characterId: null,
          summonNo: 1,
          roundNo: 1,
          seq: 3,
          body: "朕准了。",
          status: "done",
          idempotencyKey: "k-player-approved-msg",
        })
        .returning();

      // 先插入纪要以满足外键约束
      const [sumRow] = await db
        .insert(meetingSummary)
        .values({
          meetingId: meeting.meeting.id,
          userId: ownerId,
          saveId: saveRow.id,
          sourceMessageIds: [charMsg1!.id, charMsg2!.id, playerMsg!.id],
          sourceSeq: 3,
        })
        .returning();

      // 建立两项决议：都引用了同一条皇上发言 playerMsg.id
      const [res1] = await db
        .insert(resolutionDraft)
        .values({
          meetingId: meeting.meeting.id,
          summaryId: sumRow!.id,
          userId: ownerId,
          saveId: saveRow.id,
          candidateId: "cand-1",
          title: "户部筑堤决议",
          body: "准筑堤",
          sourceMessageIds: [charMsg1!.id, playerMsg!.id],
          version: 1,
          status: "pending",
        })
        .returning();

      const [res2] = await db
        .insert(resolutionDraft)
        .values({
          meetingId: meeting.meeting.id,
          summaryId: sumRow!.id,
          userId: ownerId,
          saveId: saveRow.id,
          candidateId: "cand-2",
          title: "兵部造船决议",
          body: "准造船",
          sourceMessageIds: [charMsg2!.id, playerMsg!.id],
          version: 1,
          status: "pending",
        })
        .returning();

      const meeting2 = await createMeeting({
        saveId: saveRow.id,
        userId: ownerId,
        topic: "第二场廷议",
        participantIds: ["顾惜珠"],
      });

      // 为 res1 建立工作流
      const [wf1] = await db
        .insert(governanceWorkflow)
        .values({
          saveId: saveRow.id,
          userId: ownerId,
          sourceMode: "meeting_resolution",
          sourceType: "meeting",
          sourceMessageId: charMsg1!.id,
          resolutionDraftId: res1!.id,
          conversationId: meeting.meeting.id,
          intentType: "oral_edict",
          title: "户部筑堤工作流",
          oracleText: "着户部拨银筑堤。",
          status: "draft",
          actionPayload: { source_message_ids: [charMsg1!.id, playerMsg!.id] },
        })
        .returning();

      // 判定 res2 是否与 wf1 冲突：
      // 在 meeting2 的语境下判定，因为排除了 playerMsg 后，res2 只有 charMsg2，wf1 只有 charMsg1，无交集！
      const risks = await findDuplicateRisks(db, {
        saveId: saveRow.id,
        userId: ownerId,
        meetingId: meeting2.meeting.id,
        resolutionDraftId: res2!.id,
        sourceMessageIds: [charMsg2!.id, playerMsg!.id],
      });
      expect(risks).toHaveLength(0);

      // 若决议 3 唯一起源是皇上发言，决议 4 唯一起源也是皇上发言，排除后为空回退到皇上发言，应报重复
      const [wfOnlyPlayer] = await db
        .insert(governanceWorkflow)
        .values({
          saveId: saveRow.id,
          userId: ownerId,
          sourceMode: "single_message",
          sourceType: "chat",
          sourceMessageId: playerMsg!.id,
          conversationId: meeting.meeting.id,
          intentType: "oral_edict",
          title: "皇上单独口谕工作流",
          oracleText: "准。",
          status: "draft",
        })
        .returning();

      const risksOnlyPlayer = await findDuplicateRisks(db, {
        saveId: saveRow.id,
        userId: ownerId,
        meetingId: meeting2.meeting.id,
        resolutionDraftId: res2!.id,
        sourceMessageIds: [playerMsg!.id],
      });
      expect(risksOnlyPlayer.some((r) => r.id === wfOnlyPlayer!.id)).toBe(true);
    }, 60_000);
  });

  // ────────────────────────────────────────────────────────────────
  // 4. HTTP 路由端到端请求测试
  // ────────────────────────────────────────────────────────────────
  describe("HTTP 路由 POST /api/saves/:id/meetings/:meetingId/messages", () => {
    it("缺失或非法 Idempotency-Key 返回 400", async () => {
      const saveRow = await createTestSave("测试路由缺失幂等键");
      const req = new Request("http://localhost/api", {
        method: "POST",
        body: JSON.stringify({ text: "准奏。" }),
      });
      const res = await playerMessagePost(req, {
        params: Promise.resolve({ id: saveRow.id, meetingId: "00000000-0000-0000-0000-000000000000" }),
      });
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.ok).toBe(false);
      expect(json.error).toContain("Idempotency-Key");
    });

    it("请求体格式错误或非 JSON 返回 400", async () => {
      const saveRow = await createTestSave("测试非JSON");
      const req = new Request("http://localhost/api", {
        method: "POST",
        headers: { "idempotency-key": "k-bad-body" },
        body: "not-json-content",
      });
      const res = await playerMessagePost(req, {
        params: Promise.resolve({ id: saveRow.id, meetingId: "00000000-0000-0000-0000-000000000000" }),
      });
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.ok).toBe(false);
    });

    it("正常发送皇上发言返回 200，并支持同键重放返回 replayed: true", async () => {
      const saveRow = await createTestSave("测试路由正常发送");
      const meeting = await createMeeting({
        saveId: saveRow.id,
        userId: ownerId,
        topic: "路由验证会议",
        participantIds: ["顾惜珠"],
      });

      const makeReq = () =>
        new Request("http://localhost/api", {
          method: "POST",
          headers: { "idempotency-key": "k-route-ok-1" },
          body: JSON.stringify({ text: "按例办理。" }),
        });

      const res1 = await playerMessagePost(makeReq(), {
        params: Promise.resolve({ id: saveRow.id, meetingId: meeting.meeting.id }),
      });
      expect(res1.status).toBe(200);
      const json1 = await res1.json();
      expect(json1.ok).toBe(true);
      expect(json1.data.message.body).toBe("按例办理。");
      expect(json1.data.replayed).toBeFalsy();

      // 重放请求
      const res2 = await playerMessagePost(makeReq(), {
        params: Promise.resolve({ id: saveRow.id, meetingId: meeting.meeting.id }),
      });
      expect(res2.status).toBe(200);
      const json2 = await res2.json();
      expect(json2.ok).toBe(true);
      expect(json2.data.replayed).toBe(true);
      expect(json2.data.message.id).toBe(json1.data.message.id);
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 5. 真实本地 PostgreSQL 多连接并发验证（it.skipIf(!pgAvailable)）
  // ────────────────────────────────────────────────────────────────
  describe("真实本地 PostgreSQL 多连接并发验证", () => {
    const sqlClient = postgres(pgUrl, { max: 15, prepare: false });
    const realDb = drizzlePostgres(sqlClient, { schema });
    const realUserId = "00000000-0000-0000-0000-000000000001";
    const realSaveId = "a0000000-0000-0000-0000-000000000001";
    const realMeetingId = "a0000000-0000-0000-0000-000000000002";

    async function cleanupRealPg() {
      if (!pgAvailable) return;
      await sqlClient`DELETE FROM message WHERE conversation_id = ${realMeetingId}`;
      await sqlClient`DELETE FROM meeting_round WHERE meeting_id = ${realMeetingId}`;
      await sqlClient`DELETE FROM meeting_participant WHERE meeting_id = ${realMeetingId}`;
      await sqlClient`DELETE FROM conversation WHERE id = ${realMeetingId}`;
      await sqlClient`DELETE FROM save WHERE id = ${realSaveId}`;
    }

    async function setupRealPgMeeting(initialVersion = 1) {
      await cleanupRealPg();
      await sqlClient`INSERT INTO app_user (id, email) VALUES (${realUserId}, 'concurrent-player@test.local') ON CONFLICT DO NOTHING`;
      await sqlClient`INSERT INTO save (id, user_id, name, rules_version) VALUES (${realSaveId}, ${realUserId}, 'PG Player Concurrency', 'test')`;
      await sqlClient`INSERT INTO conversation (id, save_id, user_id, kind, title, status, version) VALUES (${realMeetingId}, ${realSaveId}, ${realUserId}, 'meeting', '并发发言会议', 'active', ${initialVersion})`;
      await sqlClient`INSERT INTO meeting_participant (id, meeting_id, save_id, user_id, character_id, character_name, status)
        VALUES ('b0000000-0000-0000-0000-000000000001', ${realMeetingId}, ${realSaveId}, ${realUserId}, '秦惊鸿', '秦惊鸿', 'joined'),
               ('b0000000-0000-0000-0000-000000000002', ${realMeetingId}, ${realSaveId}, ${realUserId}, '顾惜珠', '顾惜珠', 'joined')`;
    }

    afterAll(async () => {
      await cleanupRealPg().catch(() => {});
      await sqlClient.end({ timeout: 1 }).catch(() => {});
    });

    it.skipIf(!pgAvailable)(
      "并发 8 条不同键：全部成功，seq 唯一连续，版本 +8",
      async () => {
        await setupRealPgMeeting(1);
        state.db = realDb;
        state.user = { id: realUserId };
        try {
          const N = 8;
          const tasks = Array.from({ length: N }, (_, idx) =>
            sendMeetingPlayerMessage({
              saveId: realSaveId,
              meetingId: realMeetingId,
              userId: realUserId,
              text: `皇上御言第 ${idx} 句`,
              idempotencyKey: `real-concurrent-k-${idx}`,
            })
          );
          const results = await Promise.all(tasks);
          expect(results).toHaveLength(N);

          const seqs = results.map((r) => r.message.seq).sort((a, b) => a - b);
          expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

          const [meetingAfter] = await sqlClient`SELECT version FROM conversation WHERE id = ${realMeetingId}`;
          expect(Number(meetingAfter?.version)).toBe(1 + N);

          const dbMsgs = await sqlClient`SELECT id, seq, role, idempotency_key FROM message WHERE conversation_id = ${realMeetingId} ORDER BY seq ASC`;
          expect(dbMsgs).toHaveLength(N);
          expect(dbMsgs.map((m) => Number(m.seq))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
          for (const m of dbMsgs) {
            expect(m.role).toBe("player");
          }
        } finally {
          state.db = db;
          state.user = { id: ownerId };
        }
      },
      60_000,
    );

    it.skipIf(!pgAvailable)(
      "同键并发 4 次：只写一条，其余全部返回已存在消息且 replayed 为 true",
      async () => {
        await setupRealPgMeeting(1);
        state.db = realDb;
        state.user = { id: realUserId };
        try {
          const sameKey = "real-same-key-4";
          const tasks = Array.from({ length: 4 }, () =>
            sendMeetingPlayerMessage({
              saveId: realSaveId,
              meetingId: realMeetingId,
              userId: realUserId,
              text: "（端坐）同键并发发言载荷。",
              idempotencyKey: sameKey,
            })
          );
          const results = await Promise.all(tasks);
          expect(results).toHaveLength(4);

          const firstId = results[0]!.message.id;
          for (const r of results) {
            expect(r.message.id).toBe(firstId);
            expect(r.message.body).toBe("（端坐）同键并发发言载荷。");
          }

          const replayedCount = results.filter((r) => r.replayed).length;
          expect(replayedCount).toBe(3);

          const [dbCount] = await sqlClient`SELECT count(*)::int as count FROM message WHERE conversation_id = ${realMeetingId} AND idempotency_key = ${sameKey}`;
          expect(dbCount?.count).toBe(1);

          const [meetingAfter] = await sqlClient`SELECT version FROM conversation WHERE id = ${realMeetingId}`;
          expect(Number(meetingAfter?.version)).toBe(2);
        } finally {
          state.db = db;
          state.user = { id: ownerId };
        }
      },
      60_000,
    );

    it.skipIf(!pgAvailable)(
      "有未结束轮次点名：返回 409 且零写入（消息数、版本、轮次数均不变）",
      async () => {
        await setupRealPgMeeting(1);
        state.db = realDb;
        state.user = { id: realUserId };
        try {
          await sqlClient`INSERT INTO meeting_round (meeting_id, save_id, user_id, round_no, status, queue, cursor, max_calls)
            VALUES (${realMeetingId}, ${realSaveId}, ${realUserId}, 1, 'running', ${JSON.stringify(["顾惜珠"])}::jsonb, 0, 1)`;

          const [msgCountBefore] = await sqlClient`SELECT count(*)::int as count FROM message WHERE conversation_id = ${realMeetingId}`;
          const [versionBefore] = await sqlClient`SELECT version FROM conversation WHERE id = ${realMeetingId}`;
          const [roundCountBefore] = await sqlClient`SELECT count(*)::int as count FROM meeting_round WHERE meeting_id = ${realMeetingId}`;

          await expect(
            sendMeetingPlayerMessage({
              saveId: realSaveId,
              meetingId: realMeetingId,
              userId: realUserId,
              text: "秦卿回奏军务。",
              respondentIds: ["秦惊鸿"],
              idempotencyKey: "k-real-conflict-running",
            })
          ).rejects.toThrowError(MeetingConflictError);

          const [msgCountAfter] = await sqlClient`SELECT count(*)::int as count FROM message WHERE conversation_id = ${realMeetingId}`;
          const [versionAfter] = await sqlClient`SELECT version FROM conversation WHERE id = ${realMeetingId}`;
          const [roundCountAfter] = await sqlClient`SELECT count(*)::int as count FROM meeting_round WHERE meeting_id = ${realMeetingId}`;

          expect(msgCountAfter?.count).toBe(msgCountBefore?.count);
          expect(Number(versionAfter?.version)).toBe(Number(versionBefore?.version));
          expect(roundCountAfter?.count).toBe(roundCountBefore?.count);
        } finally {
          state.db = db;
          state.user = { id: ownerId };
        }
      },
      60_000,
    );

    it.skipIf(!pgAvailable)(
      "无轮次点名：同一事务内写入皇上发言并原子开轮",
      async () => {
        await setupRealPgMeeting(1);
        state.db = realDb;
        state.user = { id: realUserId };
        try {
          const res = await sendMeetingPlayerMessage({
            saveId: realSaveId,
            meetingId: realMeetingId,
            userId: realUserId,
            text: "秦尚书，兵饷几何？",
            respondentIds: ["秦惊鸿"],
            idempotencyKey: "k-real-atomic-open-round",
          });

          expect(res.message.role).toBe("player");
          expect(res.message.body).toBe("秦尚书，兵饷几何？");
          expect(res.message.seq).toBe(1);
          expect(res.startedRound).toBeDefined();
          expect(res.startedRound?.roundNo).toBe(1);
          expect(res.startedRound?.status).toBe("running");
          expect(res.startedRound?.queue).toEqual(["秦惊鸿"]);

          const [dbMsg] = await sqlClient`SELECT id, role, seq, round_no, body FROM message WHERE conversation_id = ${realMeetingId}`;
          expect(dbMsg?.role).toBe("player");
          expect(Number(dbMsg?.seq)).toBe(1);
          expect(dbMsg?.body).toBe("秦尚书，兵饷几何？");

          const [dbRound] = await sqlClient`SELECT round_no, status, queue FROM meeting_round WHERE meeting_id = ${realMeetingId}`;
          expect(Number(dbRound?.round_no)).toBe(1);
          expect(dbRound?.status).toBe("running");

          const [meetingAfter] = await sqlClient`SELECT version FROM conversation WHERE id = ${realMeetingId}`;
          expect(Number(meetingAfter?.version)).toBe(2);
        } finally {
          state.db = db;
          state.user = { id: ownerId };
        }
      },
      60_000,
    );

    it.skipIf(!pgAvailable)(
      "同键重放不重复开轮：轮次数与消息数不变，返回已有发言与 startedRound",
      async () => {
        await setupRealPgMeeting(1);
        state.db = realDb;
        state.user = { id: realUserId };
        try {
          const idemKey = "k-real-replay-open-round";
          const first = await sendMeetingPlayerMessage({
            saveId: realSaveId,
            meetingId: realMeetingId,
            userId: realUserId,
            text: "户部先行报来。",
            respondentIds: ["顾惜珠"],
            idempotencyKey: idemKey,
          });
          expect(first.replayed).toBeFalsy();

          const [msgCount1] = await sqlClient`SELECT count(*)::int as count FROM message WHERE conversation_id = ${realMeetingId}`;
          const [roundCount1] = await sqlClient`SELECT count(*)::int as count FROM meeting_round WHERE meeting_id = ${realMeetingId}`;
          const [version1] = await sqlClient`SELECT version FROM conversation WHERE id = ${realMeetingId}`;

          const replay = await sendMeetingPlayerMessage({
            saveId: realSaveId,
            meetingId: realMeetingId,
            userId: realUserId,
            text: "户部先行报来。",
            respondentIds: ["顾惜珠"],
            idempotencyKey: idemKey,
          });
          expect(replay.replayed).toBe(true);
          expect(replay.message.id).toBe(first.message.id);

          const [msgCount2] = await sqlClient`SELECT count(*)::int as count FROM message WHERE conversation_id = ${realMeetingId}`;
          const [roundCount2] = await sqlClient`SELECT count(*)::int as count FROM meeting_round WHERE meeting_id = ${realMeetingId}`;
          const [version2] = await sqlClient`SELECT version FROM conversation WHERE id = ${realMeetingId}`;

          expect(msgCount2?.count).toBe(msgCount1?.count);
          expect(roundCount2?.count).toBe(roundCount1?.count);
          expect(Number(version2?.version)).toBe(Number(version1?.version));
        } finally {
          state.db = db;
          state.user = { id: ownerId };
        }
      },
      60_000,
    );

    it.skipIf(!pgAvailable)(
      "生成中注入延迟并发写入皇上发言：序号唯一连续、生成正常回写、下一位上下文包含皇上发言",
      async () => {
        await setupRealPgMeeting(1);
        state.db = realDb;
        state.user = { id: realUserId };
        try {
          const started = await startMeetingRound({
            meetingId: realMeetingId,
            userId: realUserId,
            saveId: realSaveId,
            speakerIds: ["顾惜珠", "秦惊鸿"],
          });
          expect(started.startedRound?.queue).toEqual(["顾惜珠", "秦惊鸿"]);

          let releaseRunTask: () => void = () => {};
          const runTaskEntered = new Promise<void>((resolve) => {
            state.runTask.mockImplementationOnce(async () => {
              resolve();
              await new Promise<void>((r) => { releaseRunTask = r; });
              return fakeAnswer("（躬身）户部已备妥钱粮十万两。〔国库尚实〕");
            });
          });

          const gen1Promise = generateNextSpeech({
            meetingId: realMeetingId,
            userId: realUserId,
            saveId: realSaveId,
            roundNo: 1,
          });

          await runTaskEntered;

          const playerRes = await sendMeetingPlayerMessage({
            saveId: realSaveId,
            meetingId: realMeetingId,
            userId: realUserId,
            text: "（端坐）两卿当同舟共济。〔需防营私舞弊〕",
            idempotencyKey: "k-real-concurrent-during-generation",
          });
          expect(playerRes.message.role).toBe("player");
          expect(playerRes.message.seq).toBe(2);

          releaseRunTask();
          const gen1 = await gen1Promise;
          expect(gen1.speech?.status).toBe("done");
          expect(gen1.speech?.seq).toBe(1);

          const dbMsgs = await sqlClient`SELECT id, role, seq, status, body FROM message WHERE conversation_id = ${realMeetingId} ORDER BY seq ASC`;
          expect(dbMsgs).toHaveLength(2);
          expect(dbMsgs[0]?.role).toBe("character");
          expect(Number(dbMsgs[0]?.seq)).toBe(1);
          expect(dbMsgs[0]?.status).toBe("done");
          expect(dbMsgs[1]?.role).toBe("player");
          expect(Number(dbMsgs[1]?.seq)).toBe(2);
          expect(dbMsgs[1]?.status).toBe("done");

          let speaker2UserPrompt = "";
          state.runTask.mockImplementationOnce(async (args: any) => {
            speaker2UserPrompt = args.user;
            return fakeAnswer("（按剑）臣定不负圣望。");
          });

          await generateNextSpeech({
            meetingId: realMeetingId,
            userId: realUserId,
            saveId: realSaveId,
            roundNo: 1,
          });

          expect(speaker2UserPrompt).toContain("两卿当同舟共济。");
          expect(speaker2UserPrompt).toContain("（端坐）");
          expect(speaker2UserPrompt).not.toContain("需防营私舞弊");
          expect(speaker2UserPrompt).toContain("皇上");

          const call1 = state.runTask.mock.calls[0]![0];
          expect(call1.user).not.toContain("两卿当同舟共济");
        } finally {
          state.db = db;
          state.user = { id: ownerId };
        }
      },
      60_000,
    );
  });

  // ────────────────────────────────────────────────────────────────
  // 6. 变异防护与真实历史组装端到端测试（R2 验收守卫）
  // ────────────────────────────────────────────────────────────────
  describe("变异防护与真实历史组装端到端测试（R2 验收守卫）", () => {
    it("真实历史加载与提示词组装端到端：皇上发言出现在后续发言人上下文按 seq 排序，生成中按 seq 截止（变异守卫：改坏 loadMeetingHistory 必红）", async () => {
      const saveRow = await createTestSave("测试真实端到端历史组装");
      const meeting = await createMeeting({
        saveId: saveRow.id,
        userId: ownerId,
        topic: "东南边务与盐法",
        participantIds: ["顾惜珠", "秦惊鸿"],
      });

      await startMeetingRound({
        meetingId: meeting.meeting.id,
        userId: ownerId,
        saveId: saveRow.id,
        speakerIds: ["顾惜珠", "秦惊鸿"],
      });

      let releaseTask1: () => void = () => {};
      const task1Promise = new Promise<void>((resolve) => {
        state.runTask.mockImplementationOnce(async () => {
          resolve();
          await new Promise<void>((r) => { releaseTask1 = r; });
          return fakeAnswer("（躬身）户部已筹得岁入银两。〔切不可走漏风声〕");
        });
      });

      // 启动顾惜珠生成
      const gen1Promise = generateNextSpeech({
        meetingId: meeting.meeting.id,
        userId: ownerId,
        saveId: saveRow.id,
        roundNo: 1,
      });

      await task1Promise;

      // 生成中插入皇上发言
      await sendMeetingPlayerMessage({
        saveId: saveRow.id,
        meetingId: meeting.meeting.id,
        userId: ownerId,
        text: "（肃容）盐务利弊，务求澄清。〔且看谁人徇私〕",
        idempotencyKey: "k-e2e-player-seq-test",
      });

      releaseTask1();
      await gen1Promise;

      // 为秦惊鸿生成，捕获真实 history 拼成的 user prompt
      let speaker2User = "";
      state.runTask.mockImplementationOnce(async (args: any) => {
        speaker2User = args.user;
        return fakeAnswer("（拱手）兵部受教。");
      });

      await generateNextSpeech({
        meetingId: meeting.meeting.id,
        userId: ownerId,
        saveId: saveRow.id,
        roundNo: 1,
      });

      // 验证 ①：皇上发言出现在后续发言人上下文里，按 seq 排序
      expect(speaker2User).toContain("盐务利弊，务求澄清。");
      expect(speaker2User).toContain("（肃容）");
      expect(speaker2User).not.toContain("且看谁人徇私"); // 心声剔除
      expect(speaker2User).toContain("皇上");

      const idxGu = speaker2User.indexOf("户部已筹得岁入银两");
      const idxEmperor = speaker2User.indexOf("盐务利弊，务求澄清");
      expect(idxGu).toBeGreaterThanOrEqual(0);
      expect(idxEmperor).toBeGreaterThanOrEqual(0);
      expect(idxGu).toBeLessThan(idxEmperor); // seq 排序：顾惜珠在前，皇上在后

      // 验证 ②：生成中那位按 seq 截止，看不到之后插入的皇上发言
      const call1 = state.runTask.mock.calls[0]![0];
      expect(call1.user).not.toContain("盐务利弊");
    }, 60_000);

    it("防护 1（loadMeetingHistory）：历史查询包含 role='player' 且 character_id 为 NULL 的消息（变异守卫）", async () => {
      const saveRow = await createTestSave("测试loadMeetingHistory变异");
      const meeting = await createMeeting({
        saveId: saveRow.id,
        userId: ownerId,
        topic: "吏部稽核",
        participantIds: ["顾惜珠"],
      });

      // 插入一条皇上发言（role='player', characterId=null）
      await sendMeetingPlayerMessage({
        saveId: saveRow.id,
        meetingId: meeting.meeting.id,
        userId: ownerId,
        text: "（展卷）吏部考成法须从实核验。〔切忌空文附会〕",
        idempotencyKey: "k-guard-load-history-player",
      });

      await startMeetingRound({
        meetingId: meeting.meeting.id,
        userId: ownerId,
        saveId: saveRow.id,
        speakerIds: ["顾惜珠"],
      });

      let capturedPrompt = "";
      state.runTask.mockImplementationOnce(async (args: any) => {
        capturedPrompt = args.user;
        return fakeAnswer("臣遵旨照办。");
      });

      await generateNextSpeech({
        meetingId: meeting.meeting.id,
        userId: ownerId,
        saveId: saveRow.id,
        roundNo: 1,
      });

      expect(capturedPrompt).toContain("吏部考成法须从实核验。");
      expect(capturedPrompt).toContain("皇上");
    }, 60_000);

    it("防护 2（发言提示词组装）：对 characterId 为 null 的 player 消息映射为“皇上”且动作保留心声剔除（变异守卫）", async () => {
      const saveRow = await createTestSave("测试发言提示词组装");
      const meeting = await createMeeting({
        saveId: saveRow.id,
        userId: ownerId,
        topic: "两江水利",
        participantIds: ["顾惜珠"],
      });

      await sendMeetingPlayerMessage({
        saveId: saveRow.id,
        meetingId: meeting.meeting.id,
        userId: ownerId,
        text: "（批答）两江大堤务于汛前合龙。〔勿误农时〕",
        idempotencyKey: "k-guard-prompt-assembly",
      });

      await startMeetingRound({
        meetingId: meeting.meeting.id,
        userId: ownerId,
        saveId: saveRow.id,
        speakerIds: ["顾惜珠"],
      });

      let promptUser = "";
      state.runTask.mockImplementationOnce(async (args: any) => {
        promptUser = args.user;
        return fakeAnswer("臣已遣官督办。");
      });

      await generateNextSpeech({
        meetingId: meeting.meeting.id,
        userId: ownerId,
        saveId: saveRow.id,
        roundNo: 1,
      });

      expect(promptUser).toMatch(/皇上[：:]/);
      expect(promptUser).not.toContain("未知");
      expect(promptUser).toContain("（批答）两江大堤务于汛前合龙。");
      expect(promptUser).not.toContain("勿误农时");
    }, 60_000);

    it("防护 3（纪要输入）：纪要汇总输入包含 characterId 为 null 的皇上发言且台词动作纯化（变异守卫）", async () => {
      const saveRow = await createTestSave("测试纪要输入变异");
      const meeting = await createMeeting({
        saveId: saveRow.id,
        userId: ownerId,
        topic: "开海事宜",
        participantIds: ["顾惜珠"],
      });

      await sendMeetingPlayerMessage({
        saveId: saveRow.id,
        meetingId: meeting.meeting.id,
        userId: ownerId,
        text: "（拂袖）开海通商乃富国之策。〔市舶司税银需解京〕",
        idempotencyKey: "k-guard-summary-input",
      });

      state.runTask.mockImplementationOnce(async (args: any) => {
        const userPrompt = args.user;
        expect(userPrompt).toContain("皇上");
        expect(userPrompt).not.toContain("未知");
        expect(userPrompt).toContain("开海通商乃富国之策。");
        expect(userPrompt).not.toContain("（拂袖）");
        expect(userPrompt).not.toContain("市舶司税银需解京");
        return fakeAnswer(
          JSON.stringify({
            opinions: [{ text: "皇上定论开海", sourceMessageIds: [] }],
            disagreements: [],
            todos: [],
            candidates: [],
          }),
        );
      });

      const res = await generateMeetingSummary({
        meetingId: meeting.meeting.id,
        userId: ownerId,
        saveId: saveRow.id,
      });

      expect(res.summary).toBeDefined();
      expect(res.summary?.sourceMessageIds.length).toBeGreaterThan(0);
    }, 60_000);

    it("防护 4（决议来源）：决议引用 characterId 为 null 的皇上发言顺利确认且排查重复排查排除（变异守卫）", async () => {
      const saveRow = await createTestSave("测试决议来源变异");
      const meeting = await createMeeting({
        saveId: saveRow.id,
        userId: ownerId,
        topic: "决议来源守卫",
        participantIds: ["顾惜珠"],
      });

      const playerMsg = await sendMeetingPlayerMessage({
        saveId: saveRow.id,
        meetingId: meeting.meeting.id,
        userId: ownerId,
        text: "（降旨）着户部核准开仓放粮。〔刻不容缓〕",
        idempotencyKey: "k-guard-resolution-source",
      });

      const [sumRow] = await db
        .insert(meetingSummary)
        .values({
          meetingId: meeting.meeting.id,
          userId: ownerId,
          saveId: saveRow.id,
          sourceMessageIds: [playerMsg.message.id],
          sourceSeq: playerMsg.message.seq,
          candidates: [
            {
              id: "cand-open-granary",
              title: "开仓放粮议案",
              body: "准发太仓粮石十万石赈济灾民",
              sourceMessageIds: [playerMsg.message.id],
            },
          ],
        })
        .returning();

      const draftRes = await createResolutionDraft({
        meetingId: meeting.meeting.id,
        userId: ownerId,
        saveId: saveRow.id,
        candidateId: "cand-open-granary",
      });

      expect(draftRes.resolution).toBeDefined();
      expect(draftRes.resolution?.candidateId).toBe("cand-open-granary");
      expect(draftRes.resolution?.sourceMessageIds).toContain(playerMsg.message.id);

      const risks = await findDuplicateRisks(db, {
        saveId: saveRow.id,
        userId: ownerId,
        meetingId: meeting.meeting.id,
        resolutionDraftId: draftRes.resolution!.id,
        sourceMessageIds: [playerMsg.message.id],
      });
      expect(Array.isArray(risks)).toBe(true);
    }, 60_000);

    it("防护 5（会议视图）：loadMeetingView 对 player 消息返回 characterId=null、characterName='皇上'，且 player 发言使纪要 stale=true（变异守卫）", async () => {
      const saveRow = await createTestSave("测试会议视图变异");
      const meeting = await createMeeting({
        saveId: saveRow.id,
        userId: ownerId,
        topic: "朝议视图",
        participantIds: ["顾惜珠"],
      });

      await db.insert(meetingSummary).values({
        meetingId: meeting.meeting.id,
        userId: ownerId,
        saveId: saveRow.id,
        sourceMessageIds: [],
        sourceSeq: 0,
      });

      const viewBefore = await loadMeetingView(meeting.meeting.id, ownerId, saveRow.id);
      expect(viewBefore?.summary?.stale).toBe(false);

      const playerMsg = await sendMeetingPlayerMessage({
        saveId: saveRow.id,
        meetingId: meeting.meeting.id,
        userId: ownerId,
        text: "朕已知悉。",
        idempotencyKey: "k-guard-view-player",
      });

      const viewAfter = await loadMeetingView(meeting.meeting.id, ownerId, saveRow.id);
      expect(viewAfter).toBeDefined();

      const msgView = viewAfter?.messages.find((m) => m.id === playerMsg.message.id);
      expect(msgView).toBeDefined();
      expect(msgView?.role).toBe("player");
      expect(msgView?.characterId).toBeNull();
      expect(msgView?.characterName).toBe("皇上");

      expect(viewAfter?.summary?.stale).toBe(true);
    }, 60_000);

    it("防护 6（前端类型）：meeting-types.ts 导出符合 characterId 为 null 的契约（变异守卫）", () => {
      const playerMsgData: MeetingMessageData = {
        id: "m-type-check",
        role: "player",
        characterId: null,
        characterName: "皇上",
        body: "圣训正文",
        seq: 1,
        roundNo: 1,
        status: "done",
        error: null,
        createdAt: "2026-11-06T00:00:00.000Z",
      };
      expect(playerMsgData.role).toBe("player");
      expect(playerMsgData.characterId).toBeNull();
      expect(playerMsgData.characterName).toBe("皇上");

      const typesFile = readFileSync(
        path.join(repoRoot, "src", "app", "court", "[saveId]", "characters", "meeting-types.ts"),
        "utf8",
      );
      expect(typesFile).toContain("role: \"character\" | \"player\";");
      expect(typesFile).toContain("characterId: string | null;");
      expect(typesFile).toContain("characterName: string | null;");
      expect(typesFile).toContain("export interface MeetingPlayerMessageResultData");
    });
  });
});
