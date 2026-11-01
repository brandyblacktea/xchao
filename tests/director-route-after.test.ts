import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  after: vi.fn(),
  send: vi.fn(),
  retry: vi.fn(),
  director: vi.fn(),
}));

vi.mock("next/server", () => ({ after: state.after }));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  apiUser: async () => ({ user: { id: "user-a", role: "player" } }),
  idempotencyKey: () => "idem-key",
}));
vi.mock("@/lib/chat/service", () => ({
  sendPlayerMessage: state.send,
  retryFailedReply: state.retry,
}));
vi.mock("@/lib/chat/director-service", () => ({
  generateDirectorNoteAfterReply: state.director,
}));

import { POST as postMessage, maxDuration as messageMaxDuration } from "@/app/api/saves/[id]/characters/[characterId]/conversation/messages/route";
import { POST as postRetry, maxDuration as retryMaxDuration } from "@/app/api/saves/[id]/characters/[characterId]/conversation/messages/[messageId]/retry/route";

/**
 * A⑨：回复成功后必须用 Next `after()` 排队导演生成，而不是不等待的 Promise。
 * 这里把 after 换成 spy，直接执行回调，断言参数与只排队一次。
 */

function msgParams() {
  return { params: Promise.resolve({ id: "save-a", characterId: "char-a" }) };
}
function retryParams() {
  return { params: Promise.resolve({ id: "save-a", characterId: "char-a", messageId: "reply-a" }) };
}

beforeEach(() => {
  state.after.mockReset();
  state.send.mockReset();
  state.retry.mockReset();
  state.director.mockReset();
  state.director.mockResolvedValue({ status: "generated" });
});

describe("导演提示 after() 调度（路由层）", () => {
  it("发送回复成功：after 排队一次，回调调用生成服务且不阻塞响应", async () => {
    state.send.mockResolvedValue({
      conversation: { id: "conv-a", saveId: "save-a" },
      send: { status: "done", replyMessageId: "reply-a", replayed: false },
    });
    const res = await postMessage(
      new Request("http://local/api/saves/save-a/characters/char-a/conversation/messages", {
        method: "POST",
        headers: { "idempotency-key": "key-1" },
        body: JSON.stringify({ text: "你好" }),
      }),
      msgParams(),
    );
    expect(res.status).toBe(200);
    expect(state.after).toHaveBeenCalledTimes(1);
    const callback = state.after.mock.calls[0]![0] as () => Promise<void>;
    await callback();
    expect(state.director).toHaveBeenCalledWith({
      conversationId: "conv-a",
      saveId: "save-a",
      userId: "user-a",
      replyMessageId: "reply-a",
    });
    expect(state.send).toHaveBeenCalledTimes(1);
  });

  it("回复失败或同键回放：不排队导演生成", async () => {
    state.send.mockResolvedValue({
      conversation: { id: "conv-a", saveId: "save-a" },
      send: { status: "failed", replyMessageId: "reply-a", replayed: false },
    });
    await postMessage(
      new Request("http://local/api/saves/save-a/characters/char-a/conversation/messages", {
        method: "POST",
        headers: { "idempotency-key": "key-2" },
        body: JSON.stringify({ text: "你好" }),
      }),
      msgParams(),
    );
    expect(state.after).not.toHaveBeenCalled();

    state.send.mockResolvedValue({
      conversation: { id: "conv-a", saveId: "save-a" },
      send: { status: "done", replyMessageId: "reply-a", replayed: true },
    });
    await postMessage(
      new Request("http://local/api/saves/save-a/characters/char-a/conversation/messages", {
        method: "POST",
        headers: { "idempotency-key": "key-3" },
        body: JSON.stringify({ text: "你好" }),
      }),
      msgParams(),
    );
    expect(state.after).not.toHaveBeenCalled();
  });

  it("重试成功：after 排队一次；already-done 不排队；两个路由 maxDuration=60", async () => {
    state.retry.mockResolvedValue({
      conversation: { id: "conv-a", saveId: "save-a" },
      retry: { status: "done", replyMessageId: "reply-a" },
    });
    await postRetry(
      new Request("http://local/api/saves/save-a/characters/char-a/conversation/messages/reply-a/retry", {
        method: "POST",
      }),
      retryParams(),
    );
    expect(state.after).toHaveBeenCalledTimes(1);
    const callback = state.after.mock.calls[0]![0] as () => Promise<void>;
    await callback();
    expect(state.director).toHaveBeenCalledWith({
      conversationId: "conv-a",
      saveId: "save-a",
      userId: "user-a",
      replyMessageId: "reply-a",
    });

    state.after.mockReset();
    state.retry.mockResolvedValue({
      conversation: { id: "conv-a", saveId: "save-a" },
      retry: { status: "already-done", replyMessageId: "reply-a" },
    });
    await postRetry(
      new Request("http://local/api/saves/save-a/characters/char-a/conversation/messages/reply-a/retry", {
        method: "POST",
      }),
      retryParams(),
    );
    expect(state.after).not.toHaveBeenCalled();

    expect(messageMaxDuration).toBe(60);
    expect(retryMaxDuration).toBe(60);
  });
});
