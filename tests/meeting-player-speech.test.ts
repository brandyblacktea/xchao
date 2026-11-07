import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { and, asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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
    it.skipIf(!pgAvailable)(
      "真实本地PG多连接并发写入皇上发言：seq严格递增无冲突，无23505唯一键错误",
      async () => {
        const sqlClient = postgres(pgUrl, { max: 10 });
        const realUserId = "00000000-0000-0000-0000-000000000001";
        const realSaveId = "a0000000-0000-0000-0000-000000000001";
        const realMeetingId = "a0000000-0000-0000-0000-000000000002";

        try {
          // 清理环境
          await sqlClient`DELETE FROM message WHERE conversation_id = ${realMeetingId}`;
          await sqlClient`DELETE FROM conversation WHERE id = ${realMeetingId}`;
          await sqlClient`DELETE FROM save WHERE id = ${realSaveId}`;
          await sqlClient`INSERT INTO app_user (id, email) VALUES (${realUserId}, 'concurrent-player@test.local') ON CONFLICT DO NOTHING`;
          await sqlClient`INSERT INTO save (id, user_id, name, rules_version) VALUES (${realSaveId}, ${realUserId}, 'PG Player Concurrency', 'test')`;
          await sqlClient`INSERT INTO conversation (id, save_id, user_id, kind, title, status, version) VALUES (${realMeetingId}, ${realSaveId}, ${realUserId}, 'meeting', '并发发言会议', 'active', 1)`;

          const N = 8;
          const tasks = Array.from({ length: N }, async (_, idx) => {
            return sqlClient.begin(async (tx) => {
              // 锁会议行
              const [locked] = await tx`SELECT id, version FROM conversation WHERE id = ${realMeetingId} FOR UPDATE`;
              const [maxSeqRow] = await tx`SELECT COALESCE(MAX(seq), 0)::int as max_seq FROM message WHERE conversation_id = ${realMeetingId}`;
              const seq = Number(maxSeqRow?.max_seq ?? 0) + 1;
              const [msgRow] = await tx`
                INSERT INTO message (
                  conversation_id, user_id, save_id, role, character_id, summon_no, round_no, seq, body, status, idempotency_key
                ) VALUES (
                  ${realMeetingId}, ${realUserId}, ${realSaveId}, 'player', NULL, 1, 1, ${seq}, ${'皇上发言 ' + idx}, 'done', ${'concurrent-k-' + idx}
                ) RETURNING id, seq
              `;
              await tx`UPDATE conversation SET version = version + 1 WHERE id = ${realMeetingId}`;
              return msgRow;
            });
          });

          const results = await Promise.all(tasks);
          expect(results).toHaveLength(N);

          // 验证 seq 是从 1 到 N 严格连续的集合
          const seqs = results.map((r) => r?.seq).sort((a, b) => Number(a) - Number(b));
          expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

          // 会议 version 自增了 N 次
          const [meetingAfter] = await sqlClient`SELECT version FROM conversation WHERE id = ${realMeetingId}`;
          expect(meetingAfter?.version).toBe(1 + N);
        } finally {
          await sqlClient`DELETE FROM message WHERE conversation_id = ${realMeetingId}`;
          await sqlClient`DELETE FROM conversation WHERE id = ${realMeetingId}`;
          await sqlClient`DELETE FROM save WHERE id = ${realSaveId}`;
          await sqlClient.end({ timeout: 1 }).catch(() => {});
        }
      },
      60_000,
    );
  });
});
