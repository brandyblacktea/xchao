import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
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

import { ModelUnavailableError } from "@/ai/openai-compatible";
import { GET as meetingGet } from "@/app/api/saves/[id]/meetings/[meetingId]/route";
import { POST as meetingCreatePost } from "@/app/api/saves/[id]/meetings/route";
import { appUser, meetingRound, meetingSummary, message, resolutionDraft, save, userChatSetting } from "@/db/schema";
import * as schema from "@/db/schema";
import { loadDir, writeDir } from "@/engine-client/dir";
import { sendPlayerMessage } from "@/lib/chat/service";
import {
  MeetingConflictError,
  MeetingNotFoundError,
  createMeeting,
  createResolutionDraft,
  generateMeetingSummary,
  generateNextSpeech,
  loadMeetingView,
  retryMeetingSpeech,
  startMeetingRound,
  updateMeetingStatus,
} from "@/lib/meeting/service";
import { seedOrgExt } from "@/lib/org/seed";

/**
 * P2-2 会议集成验收（同进程 PGlite，假 runTask/hasRoute，不连真模型）。
 *
 * 覆盖：兼任去重、跨部门名单、轮次每人一次、点名、暂停/结束后晚到丢弃、
 * 单条失败只重试该人、刷新恢复游标、私聊不进会议、纪要来源、决议草稿幂等、
 * 跨用户/跨存档拒绝、meeting_summary 未配降级。
 */

const client = new PGlite();
const db = drizzle(client, { schema });
let owner = "";
let other = "";

beforeAll(async () => {
  state.db = db;
  await migrate(db, { migrationsFolder: "drizzle" });
  const users = await db
    .insert(appUser)
    .values([{ email: "meeting-owner@test.invalid" }, { email: "meeting-other@test.invalid" }])
    .returning();
  owner = users[0]!.id;
  other = users[1]!.id;
}, 30_000);

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  state.user = { id: owner };
  await db.delete(userChatSetting);
  state.runTask.mockReset();
  state.hasRoute.mockReset();
  state.hasRoute.mockResolvedValue(true);
  state.runTask.mockResolvedValue(fakeAnswer("臣以为应先核账。"));
});

const ROSTER = [
  { name: "顾惜珠", post: "户部", org: "朝廷", fac: "neige", fen: "钱粮" },
  { name: "顾惜珠", post: "兵部", org: "朝廷", fac: "neige", fen: "军需" },
  { name: "秦惊鸿", post: "兵部", org: "朝廷", fac: "neige", fen: "戎政" },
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

async function makeSave(name: string, userId = owner) {
  const [row] = await db
    .insert(save)
    .values({ userId, name, rulesVersion: "test" })
    .returning();
  const { ext } = seedOrgExt(row!.id, ROSTER);
  const hubu = ext.positions.find((p) => p.name === "户部")!;
  hubu.powerIds = ["pw_ledger"];
  ext.powers.push({
    id: "pw_ledger",
    positionId: hubu.id,
    actions: ["拨款", "查账"],
    unitScope: ["*"],
    objectScope: ["*"],
    ledger: "太仓",
    limitAmount: 50,
    limitUnit: "万两",
    basis: "户部常设",
  });
  await db.transaction((tx) =>
    writeDir(tx, row!.id, {
      "world.json": Buffer.from(JSON.stringify({
        turn: 7,
        date: "嘉靖元年三月中旬",
        roster: ROSTER,
        org_ext: ext,
      })),
      "log.md": Buffer.from("会议测试起居注\n"),
    }),
  );
  return { id: row!.id, ext };
}

function cid(saveData: { ext: ReturnType<typeof seedOrgExt>["ext"] }, name: string): string {
  return saveData.ext.characters.find((c) => c.engineName === name)!.id;
}

async function makeMeeting(saveData: { id: string; ext: ReturnType<typeof seedOrgExt>["ext"] }, names: string[]) {
  return createMeeting({
    saveId: saveData.id,
    userId: owner,
    topic: "东南倭患与军饷",
    agenda: "先议军饷来源",
    participantIds: names.map((name) => cid(saveData, name)),
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForCall() {
  for (let i = 0; i < 100 && state.runTask.mock.calls.length === 0; i += 1) {
    await Promise.resolve();
  }
}

describe("召开会议与名单", () => {
  it("同一人兼多职只入会一次，保留本次岗位与组织版本快照", async () => {
    const a = await makeSave("会议名单");
    const meeting = await makeMeeting(a, ["顾惜珠", "顾惜珠", "秦惊鸿"]);
    expect(meeting.participants).toHaveLength(2);
    const gu = meeting.participants.find((p) => p.characterName === "顾惜珠")!;
    expect(gu.characterId).toBe(cid(a, "顾惜珠"));
    expect(gu.posts.map((p) => p.post).sort()).toEqual(["兵部", "户部"]);
    expect(gu.orgRevision).toBe(a.ext.revision);
    expect(meeting.meeting.status).toBe("active");
    expect(meeting.meeting.orgRevision).toBe(a.ext.revision);
  });

  it("可跨部门选人，主题/议题持久化", async () => {
    const a = await makeSave("跨部门");
    const meeting = await makeMeeting(a, ["顾惜珠", "沈清漪"]);
    expect(meeting.participants.map((p) => p.characterName).sort()).toEqual(["沈清漪", "顾惜珠"].sort());
    expect(meeting.meeting.title).toBe("东南倭患与军饷");
    expect(meeting.meeting.agenda).toBe("先议军饷来源");
  });
});

describe("轮次、点名与恢复", () => {
  it("一轮每人一次，游标持久化；点名只生成指定的人", async () => {
    const a = await makeSave("轮次");
    const meeting = await makeMeeting(a, ["顾惜珠", "秦惊鸿"]);
    const started = await startMeetingRound({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
    });
    expect(started.startedRound.maxCalls).toBe(2);
    expect(started.startedRound.queue).toHaveLength(2);

    const first = await generateNextSpeech({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id, roundNo: started.startedRound.roundNo,
    });
    expect(first.speech?.status).toBe("done");
    expect(first.messages).toHaveLength(1);
    expect(first.messages[0]!.roundNo).toBe(1);
    expect(first.currentRound?.cursor).toBe(1);
    expect(first.currentRound?.status).toBe("running");

    // 刷新：从库里重新读，游标不丢。
    const refreshed = await loadMeetingView(meeting.meeting.id, owner, a.id);
    expect(refreshed!.currentRound?.cursor).toBe(1);
    expect(refreshed!.messages).toHaveLength(1);

    const second = await generateNextSpeech({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id, roundNo: 1,
    });
    expect(second.currentRound?.cursor).toBe(2);
    expect(second.currentRound?.status).toBe("done");
    expect(second.messages).toHaveLength(2);
    expect(new Set(second.messages.map((m) => m.characterId)).size).toBe(2);
    await expect(generateNextSpeech({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id, roundNo: 1,
    })).rejects.toBeInstanceOf(MeetingConflictError);

    const named = await startMeetingRound({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
      speakerIds: [cid(a, "秦惊鸿")],
    });
    expect(named.startedRound.maxCalls).toBe(1);
    const spoken = await generateNextSpeech({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id, roundNo: named.startedRound.roundNo,
    });
    expect(spoken.messages.at(-1)?.characterName).toBe("秦惊鸿");
    expect(spoken.messages.at(-1)?.roundNo).toBe(2);
  });

  it("点名下一位可在当前轮内换人，仍保证每人一次", async () => {
    const a = await makeSave("点名换序");
    const meeting = await makeMeeting(a, ["顾惜珠", "秦惊鸿", "沈清漪"]);
    const started = await startMeetingRound({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
    });
    const queue = started.startedRound.queue;
    expect(queue).toHaveLength(3);

    await generateNextSpeech({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id, roundNo: 1,
    });
    const namedId = queue[2]!;
    const named = await generateNextSpeech({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id, roundNo: 1, speakerId: namedId,
    });
    expect(named.messages.at(-1)?.characterId).toBe(namedId);
    expect(named.currentRound?.queue[1]).toBe(namedId);
    // 原本排在下一位的人被顺延，没有被跳过，也不会重复。
    expect(named.currentRound?.queue[2]).toBe(queue[1]);
    const last = await generateNextSpeech({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id, roundNo: 1,
    });
    expect(last.currentRound?.status).toBe("done");
    expect(last.messages).toHaveLength(3);
    expect(new Set(last.messages.map((m) => m.characterId)).size).toBe(3);
  });

  it("单人失败只标该条；重试该条后继续，不重跑已成功的人", async () => {
    const a = await makeSave("单条失败");
    const meeting = await makeMeeting(a, ["顾惜珠", "秦惊鸿"]);
    const started = await startMeetingRound({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
    });
    state.runTask.mockRejectedValueOnce(new ModelUnavailableError("模型不可用：测试故障"));
    const failed = await generateNextSpeech({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id, roundNo: started.startedRound.roundNo,
    });
    expect(failed.speech?.status).toBe("failed");
    expect(failed.currentRound?.status).toBe("failed");
    expect(failed.messages).toHaveLength(1);
    expect(failed.messages[0]!.status).toBe("failed");
    expect(state.runTask).toHaveBeenCalledTimes(1);

    state.runTask.mockResolvedValueOnce(fakeAnswer("臣补一句。"));
    const retried = await retryMeetingSpeech({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
      messageId: failed.messages[0]!.id,
    });
    expect(retried.speech?.status).toBe("done");
    expect(retried.messages).toHaveLength(1);
    expect(retried.messages[0]!.body).toBe("臣补一句。");
    expect(retried.currentRound?.status).toBe("running");

    const next = await generateNextSpeech({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id, roundNo: started.startedRound.roundNo,
    });
    expect(next.messages).toHaveLength(2);
    expect(next.messages[0]!.body).toBe("臣补一句。");
    expect(state.runTask).toHaveBeenCalledTimes(3);
  });
});

describe("暂停 / 结束与晚到响应", () => {
  async function lateScenario(status: "paused" | "ended" | "canceled") {
    const a = await makeSave(`晚到-${status}`);
    const meeting = await makeMeeting(a, ["顾惜珠"]);
    const started = await startMeetingRound({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
    });
    const pending = deferred<ReturnType<typeof fakeAnswer>>();
    state.runTask.mockReturnValueOnce(pending.promise);
    const generation = generateNextSpeech({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
      roundNo: started.startedRound.roundNo,
    });
    await waitForCall();
    const changed = await updateMeetingStatus({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id, status,
    });
    expect(changed.meeting.status).toBe(status);
    pending.resolve(fakeAnswer("这句是晚到的，不应写入。"));
    const result = await generation;
    expect(result.speech?.discarded).toBe(true);
    expect(result.messages[0]!.body).toBe("");
    expect(result.messages[0]!.status).toBe("failed");
    expect(result.messages[0]!.error).toContain("晚到回复已丢弃");
    // 晚到响应不能把会议从终态救回，也不能续开。
    const after = await loadMeetingView(meeting.meeting.id, owner, a.id);
    expect(after!.meeting.status).toBe(status);
    expect(after!.messages[0]!.body).toBe("");
    await expect(generateNextSpeech({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
      roundNo: started.startedRound.roundNo,
    })).rejects.toBeInstanceOf(MeetingConflictError);
    return a;
  }

  it("暂停后晚到响应被丢弃", async () => {
    await lateScenario("paused");
  });

  it("结束后晚到响应被丢弃", async () => {
    await lateScenario("ended");
  });

  it("取消后晚到响应被丢弃", async () => {
    await lateScenario("canceled");
  });
});

describe("会议上下文、纪要与决议草稿", () => {
  it("私聊内容不进会议提示词，会议发言逐条记录", async () => {
    const a = await makeSave("上下文隔离");
    await sendPlayerMessage({
      saveId: a.id, userId: owner, key: cid(a, "顾惜珠"),
      text: "私聊暗号：玉玺藏在乾清宫。", idempotencyKey: "private-1",
    });
    const meeting = await makeMeeting(a, ["顾惜珠", "秦惊鸿"]);
    const started = await startMeetingRound({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
      speakerIds: [cid(a, "顾惜珠")],
    });
    state.runTask.mockClear();
    state.runTask.mockResolvedValueOnce(fakeAnswer("臣只就军饷说话。"));
    const spoken = await generateNextSpeech({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
      roundNo: started.startedRound.roundNo,
    });
    expect(spoken.messages).toHaveLength(1);
    expect(spoken.messages[0]!.body).toBe("臣只就军饷说话。");
    const call = state.runTask.mock.calls[0]![0] as { taskKey: string; user: string };
    expect(call.taskKey).toBe("npc_chat");
    expect(call.user).toContain("东南倭患与军饷");
    expect(call.user).not.toContain("玉玺");
    expect(call.user).not.toContain("私聊暗号");
  });

  it("纪要来源固定为已完成发言，四类分开，候选可追溯到消息 ID", async () => {
    const a = await makeSave("纪要");
    const meeting = await makeMeeting(a, ["顾惜珠", "秦惊鸿"]);
    const started = await startMeetingRound({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
    });
    await generateNextSpeech({ meetingId: meeting.meeting.id, userId: owner, saveId: a.id, roundNo: 1 });
    await generateNextSpeech({ meetingId: meeting.meeting.id, userId: owner, saveId: a.id, roundNo: 1 });
    const before = await loadMeetingView(meeting.meeting.id, owner, a.id);
    const ids = before!.messages.map((m) => m.id);

    state.runTask.mockImplementationOnce(async (input: { taskKey: string }) => {
      expect(input.taskKey).toBe("meeting_summary");
      return fakeAnswer(JSON.stringify({
        opinions: [{ text: "先核账", speaker: "顾惜珠", sourceMessageIds: [ids[0]] }],
        disagreements: [{ text: "军饷缓急有分歧", topic: "军饷", sourceMessageIds: [ids[1]] }],
        todos: [{ text: "核太仓", owner: "顾惜珠", sourceMessageIds: ids }],
        candidates: [{
          id: "cand_1", title: "先核账再拨饷", body: "命户部核账后另议。", sourceMessageIds: ids,
        }],
      }));
    });
    const summarized = await generateMeetingSummary({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
    });
    expect(summarized.summaryRequest.status).toBe("done");
    expect(summarized.summary!.sourceMessageIds.sort()).toEqual([...ids].sort());
    expect(summarized.summary!.opinions).toHaveLength(1);
    expect(summarized.summary!.disagreements).toHaveLength(1);
    expect(summarized.summary!.todos).toHaveLength(1);
    expect(summarized.summary!.candidates[0]!.sourceMessageIds.sort()).toEqual([...ids].sort());
    const summaryCall = state.runTask.mock.calls.at(-1)![0] as { taskKey: string; user: string };
    expect(summaryCall.taskKey).toBe("meeting_summary");
    expect(summaryCall.user).toContain(ids[0]!);
  });

  it("meeting_summary 未配时给设置入口，不崩溃、不写纪要", async () => {
    const a = await makeSave("纪要未配");
    const meeting = await makeMeeting(a, ["顾惜珠"]);
    await startMeetingRound({ meetingId: meeting.meeting.id, userId: owner, saveId: a.id });
    await generateNextSpeech({ meetingId: meeting.meeting.id, userId: owner, saveId: a.id, roundNo: 1 });
    state.runTask.mockClear();
    state.hasRoute.mockImplementation(async (key: string) => key !== "meeting_summary");
    const out = await generateMeetingSummary({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
    });
    expect(out.summaryRequest.status).toBe("unavailable");
    expect(out.summaryRequest.notice).toContain("/settings/llm");
    expect(out.summary).toBeNull();
    expect(state.runTask).not.toHaveBeenCalled();
    const rows = await db.select().from(meetingSummary).where(eq(meetingSummary.meetingId, meeting.meeting.id));
    expect(rows).toHaveLength(0);
  });

  it("决议草稿状态固定待办理；重复确认不重复创建；不调模型、不改存档", async () => {
    const a = await makeSave("决议草稿");
    const meeting = await makeMeeting(a, ["顾惜珠"]);
    await startMeetingRound({ meetingId: meeting.meeting.id, userId: owner, saveId: a.id });
    await generateNextSpeech({ meetingId: meeting.meeting.id, userId: owner, saveId: a.id, roundNo: 1 });
    const beforeSummary = await loadMeetingView(meeting.meeting.id, owner, a.id);
    const ids = beforeSummary!.messages.map((m) => m.id);
    state.runTask.mockImplementationOnce(async () => fakeAnswer(JSON.stringify({
      opinions: [], disagreements: [], todos: [],
      candidates: [{ id: "cand_1", title: "先核账", body: "命户部核账。", sourceMessageIds: ids }],
    })));
    const summarized = await generateMeetingSummary({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
    });
    const candidate = summarized.summary!.candidates[0]!;
    const runCalls = state.runTask.mock.calls.length;
    const beforeDir = await loadDir(db, a.id);
    const [beforeSave] = await db.select().from(save).where(eq(save.id, a.id));

    const first = await createResolutionDraft({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id, candidateId: candidate.id,
    });
    expect(first.resolution.status).toBe("pending");
    expect(first.resolution.notice).toContain("待办理");
    expect(first.resolution.body).toBe("命户部核账。");
    expect(first.resolution.sourceMessageIds).toEqual(ids);
    expect(first.resolution.version).toBeGreaterThan(0);

    const again = await createResolutionDraft({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id, candidateId: candidate.id,
    });
    expect(again.replayed).toBe(true);
    expect(again.resolution.id).toBe(first.resolution.id);
    const rows = await db.select().from(resolutionDraft).where(eq(resolutionDraft.meetingId, meeting.meeting.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("pending");
    expect(state.runTask).toHaveBeenCalledTimes(runCalls);
    expect(await loadDir(db, a.id)).toEqual(beforeDir);
    const [afterSave] = await db.select().from(save).where(eq(save.id, a.id));
    expect(afterSave!.version).toBe(beforeSave!.version);
  });
});

describe("访问控制", () => {
  it("跨用户/跨存档拒绝，写接口缺 Idempotency-Key 返回 400", async () => {
    const a = await makeSave("访问控制 A");
    const b = await makeSave("访问控制 B");
    const meeting = await makeMeeting(a, ["顾惜珠"]);
    state.user = { id: other };
    expect(await loadMeetingView(meeting.meeting.id, other, a.id)).toBeNull();
    await expect(startMeetingRound({
      meetingId: meeting.meeting.id, userId: other, saveId: a.id,
    })).rejects.toBeInstanceOf(MeetingNotFoundError);
    state.user = { id: owner };
    await expect(startMeetingRound({
      meetingId: meeting.meeting.id, userId: owner, saveId: b.id,
    })).rejects.toBeInstanceOf(MeetingNotFoundError);

    const getRoute = await meetingGet(
      new Request("http://local.invalid"),
      { params: Promise.resolve({ id: a.id, meetingId: meeting.meeting.id }) },
    );
    expect(getRoute.status).toBe(200);

    state.user = { id: other };
    const denied = await meetingGet(
      new Request("http://local.invalid"),
      { params: Promise.resolve({ id: a.id, meetingId: meeting.meeting.id }) },
    );
    expect(denied.status).toBe(404);
  });

  it("会议创建接口缺 Idempotency-Key 拒绝", async () => {
    const a = await makeSave("接口键");
    const response = await meetingCreatePost(
      new Request("http://local.invalid", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ topic: "无键", participantIds: [cid(a, "顾惜珠")] }),
      }),
      { params: Promise.resolve({ id: a.id }) },
    );
    expect(response.status).toBe(400);
  });
});

/**
 * F10：暂停恢复后的旧响应不能完成新一轮的 B 发言，也不能把 B 所在轮次
 * 提前置 done/running。每次生成用 token + epoch + messageId 持有，
 * 收尾只允许改自己仍持有的消息/轮次。
 */
describe("F10：晚到旧尝试与租约", () => {
  it("暂停→恢复→B 生成中，旧 A 晚到只丢自己，不改 B 的轮次", async () => {
    const a = await makeSave("F10 暂停恢复");
    const meeting = await makeMeeting(a, ["顾惜珠", "秦惊鸿"]);
    const started = await startMeetingRound({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
    });
    const pendingA = deferred<ReturnType<typeof fakeAnswer>>();
    const pendingB = deferred<ReturnType<typeof fakeAnswer>>();
    const enteredA = deferred<void>();
    const enteredB = deferred<void>();
    state.runTask
      .mockImplementationOnce(() => { enteredA.resolve(); return pendingA.promise; })
      .mockImplementationOnce(() => { enteredB.resolve(); return pendingB.promise; });

    const first = generateNextSpeech({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
      roundNo: started.startedRound.roundNo,
    });
    await enteredA.promise;

    await updateMeetingStatus({ meetingId: meeting.meeting.id, userId: owner, saveId: a.id, status: "paused" });
    let [round] = await db.select().from(meetingRound).where(eq(meetingRound.meetingId, meeting.meeting.id));
    expect(round!.status).toBe("paused");
    expect(round!.generationToken).toBeNull();

    await updateMeetingStatus({ meetingId: meeting.meeting.id, userId: owner, saveId: a.id, status: "active" });
    [round] = await db.select().from(meetingRound).where(eq(meetingRound.meetingId, meeting.meeting.id));
    expect(round!.status).toBe("running");
    expect(round!.generationToken).toBeNull();

    // B：恢复后的下一位（秦惊鸿）开始生成。
    const second = generateNextSpeech({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
      roundNo: started.startedRound.roundNo,
    });
    await enteredB.promise;
    [round] = await db.select().from(meetingRound).where(eq(meetingRound.meetingId, meeting.meeting.id));
    expect(round!.status).toBe("generating");
    const bToken = round!.generationToken;
    expect(bToken).toBeTruthy();

    // A 晚到：只丢 A 自己，B 的轮次仍是 generating，token 不变。
    pendingA.resolve(fakeAnswer("旧 A 的晚到回复"));
    const resultA = await first;
    expect(resultA.speech?.discarded).toBe(true);
    [round] = await db.select().from(meetingRound).where(eq(meetingRound.meetingId, meeting.meeting.id));
    expect(round!.status).toBe("generating");
    expect(round!.generationToken).toBe(bToken);

    // B 正常收尾后才由 B 改轮次；因本轮 A 已失败，终态是 failed（可重试 A），
    // 但绝不能是 A 晚到时提前置的 done/running。
    pendingB.resolve(fakeAnswer("B 的新回复"));
    const resultB = await second;
    expect(resultB.speech?.discarded).toBe(false);
    [round] = await db.select().from(meetingRound).where(eq(meetingRound.meetingId, meeting.meeting.id));
    expect(round!.status).toBe("failed");

    const rows = await db.select().from(message).where(eq(message.conversationId, meeting.meeting.id));
    expect(rows.find((m) => m.characterId === cid(a, "顾惜珠"))!.body).toBe("");
    expect(rows.find((m) => m.characterId === cid(a, "秦惊鸿"))!.body).toBe("B 的新回复");
  });

  it("单条重试只改自己，不影响本轮已成功的发言", async () => {
    const a = await makeSave("F10 单条重试");
    const meeting = await makeMeeting(a, ["顾惜珠", "秦惊鸿"]);
    const started = await startMeetingRound({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
    });
    const first = await generateNextSpeech({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
      roundNo: started.startedRound.roundNo,
    });
    expect(first.messages[0]!.body).toBe("臣以为应先核账。");

    state.runTask.mockRejectedValueOnce(new ModelUnavailableError("第二位失败"));
    const failed = await generateNextSpeech({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
      roundNo: started.startedRound.roundNo,
    });
    expect(failed.messages[1]!.status).toBe("failed");

    state.runTask.mockResolvedValueOnce(fakeAnswer("第二位补上"));
    const retried = await retryMeetingSpeech({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
      messageId: failed.messages[1]!.id,
    });
    expect(retried.speech?.status).toBe("done");
    expect(retried.messages[0]!.body).toBe("臣以为应先核账。");
    expect(retried.messages[0]!.status).toBe("done");
    expect(retried.messages[1]!.body).toBe("第二位补上");
    expect(retried.currentRound?.status).toBe("done");
    expect(state.runTask).toHaveBeenCalledTimes(3);
  });

  it("过期 generating 租约被读取时回收为 failed，旧请求晚到也不改轮次", async () => {
    const a = await makeSave("F10 过期回收");
    const meeting = await makeMeeting(a, ["顾惜珠"]);
    const started = await startMeetingRound({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
    });
    const pending = deferred<ReturnType<typeof fakeAnswer>>();
    const entered = deferred<void>();
    state.runTask.mockImplementationOnce(() => { entered.resolve(); return pending.promise; });
    const generation = generateNextSpeech({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
      roundNo: started.startedRound.roundNo,
    });
    await entered.promise;

    await db
      .update(meetingRound)
      .set({ leaseUntil: new Date(Date.now() - 1000) })
      .where(eq(meetingRound.meetingId, meeting.meeting.id));

    const view = await loadMeetingView(meeting.meeting.id, owner, a.id);
    expect(view!.messages[0]!.status).toBe("failed");
    expect(view!.messages[0]!.error).toContain("生成中断");
    expect(view!.currentRound?.status).toBe("failed");
    let [round] = await db.select().from(meetingRound).where(eq(meetingRound.meetingId, meeting.meeting.id));
    expect(round!.generationToken).toBeNull();
    expect(round!.leaseUntil).toBeNull();

    pending.resolve(fakeAnswer("断线后才到的回复"));
    const late = await generation;
    expect(late.speech?.discarded).toBe(true);
    [round] = await db.select().from(meetingRound).where(eq(meetingRound.meetingId, meeting.meeting.id));
    expect(round!.status).toBe("failed");
    const rows = await db.select().from(message).where(eq(message.conversationId, meeting.meeting.id));
    expect(rows[0]!.body).toBe("");
    expect(rows[0]!.status).toBe("failed");

    // 回收后可以单独重试这条，不新增玩家/其他发言。
    state.runTask.mockResolvedValueOnce(fakeAnswer("补上的发言"));
    const retried = await retryMeetingSpeech({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
      messageId: rows[0]!.id,
    });
    expect(retried.speech?.status).toBe("done");
    expect(retried.messages).toHaveLength(1);
  });
});

/**
 * 配额：SPEC §4.13 已明确、可落地的会议限制。
 *
 * - 每轮每位参会人最多发言一次；
 * - 单次生成只推进一位，不无限自动互聊；
 * - 下一轮必须由玩家显式触发；
 * - 开始一轮前返回本轮最多调用次数（maxCalls）。
 *
 * 「每档每日 LLM 调用次数上限」数值未定（SPEC §3.5.4:900、§5.9:1419），
 * 这里不写死任何每日数值，也不宣称已有限额停止自动轮。
 */
describe("配额：会议每轮限制", () => {
  it("每人每轮一次、单次生成不自动续跑、下一轮由玩家触发，并显示 maxCalls", async () => {
    const a = await makeSave("配额会议");
    const meeting = await makeMeeting(a, ["顾惜珠", "秦惊鸿"]);
    const started = await startMeetingRound({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
    });
    expect(started.startedRound.maxCalls).toBe(2);
    expect(started.startedRound.queue).toHaveLength(2);

    await generateNextSpeech({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
      roundNo: started.startedRound.roundNo,
    });
    // 一次接口调用只生成一位；不会自动把下一位也调模型。
    expect(state.runTask).toHaveBeenCalledTimes(1);
    const midway = await loadMeetingView(meeting.meeting.id, owner, a.id);
    expect(midway!.rounds).toHaveLength(1);
    expect(midway!.currentRound?.status).toBe("running");
    expect(midway!.currentRound?.cursor).toBe(1);
    expect(midway!.messages).toHaveLength(1);

    // 已发过言的人不能再被点名重复发言。
    await expect(generateNextSpeech({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
      roundNo: started.startedRound.roundNo,
      speakerId: cid(a, "顾惜珠"),
    })).rejects.toBeInstanceOf(MeetingConflictError);

    // 本轮结束后不会自动开下一轮；必须玩家显式 startMeetingRound。
    await generateNextSpeech({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
      roundNo: started.startedRound.roundNo,
    });
    const done = await loadMeetingView(meeting.meeting.id, owner, a.id);
    expect(done!.rounds).toHaveLength(1);
    expect(done!.currentRound?.status).toBe("done");
    const next = await startMeetingRound({
      meetingId: meeting.meeting.id, userId: owner, saveId: a.id,
    });
    expect(next.startedRound.roundNo).toBe(2);
    expect(next.startedRound.maxCalls).toBe(2);
  });
});


/**
 * 对话设置也作用于会议发言（SPEC §4.9）：用词温度与降一档篇幅。
 */
describe("对话设置：会议发言的温度与篇幅", () => {
  it("用词多变传 0.9；详尽档在会议降为适中篇幅", async () => {
    await db.insert(userChatSetting).values({
      userId: owner,
      length: "详尽",
      historyLimit: 24,
      tone: "多变",
    });
    const a = await makeSave("会议设置");
    const meeting = await makeMeeting(a, ["顾惜珠", "秦惊鸿"]);
    const started = await startMeetingRound({ meetingId: meeting.meeting.id, userId: owner, saveId: a.id });
    await generateNextSpeech({
      meetingId: meeting.meeting.id,
      userId: owner,
      saveId: a.id,
      roundNo: started.startedRound.roundNo,
    });
    const call = state.runTask.mock.calls[0]![0] as { temperature?: number; system: string };
    expect(call.temperature).toBe(0.9);
    expect(call.system).toContain("篇幅：适中");
    expect(call.system).not.toContain("篇幅：详尽");
  });
});
