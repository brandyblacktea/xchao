import { describe, expect, it } from "vitest";

import {
  PROACTIVE_MESSAGE_MAX,
  PROACTIVE_SAFETY_LINES,
  ProactiveContactInputError,
  ProactiveContactOutputError,
  ProactiveContactSkippedError,
  buildProactiveContactPrompt,
  parseProactiveContactOutput,
  prepareProactiveContact,
  proactiveContactOutputSchema,
  type ProactiveContactInput,
  type ProactiveSourceSnapshot,
} from "@/prompts/proactive-contact";

/** 对话外主动联系：提示词、最小输入/输出提案与合成契约测试（不接服务、不调真实模型）。 */

const validSource = {
  kind: "public_event" as const,
  sourceRef: "event:42",
  text: "户部奏：浙江水患，灾民待赈，请拨银救济。",
  turn: 42,
  status: "valid" as const,
};

const baseInput: ProactiveContactInput = {
  mode: "proactive_contact",
  identity: {
    name: "顾惜珠",
    persona: "谨慎寡言，念旧。",
    conduct: "凡事先请旨，不越权。",
    posts: [{ org: "户部", post: "主事", duty: "掌钱粮账目" }],
    scale: "含蓄",
    scaleNote: null,
  },
  source: validSource,
  player: {
    allowsContact: true,
    preferenceNote: "最近可谈赈济，但不要催问进度。",
    allowedContext: [{ label: "玩家偏好", text: "可在浙江赈济一事上主动说一句。" }],
  },
  trustedScope: {
    userId: "10000000-0000-0000-0000-000000000001",
    saveId: "20000000-0000-0000-0000-000000000001",
    characterId: "c_gu_xizhu",
  },
  trustedVersions: {
    sourceAuthRevision: 3,
    playerGateRevision: 1,
  },
};

const validOutput = {
  shouldContact: true,
  message: "臣见浙江水患未平，想问陛下是否先拨一笔赈银应急？",
};

function build(
  overrides: Partial<ProactiveContactInput> = {},
  source: Partial<ProactiveSourceSnapshot> | null | undefined = undefined,
) {
  return buildProactiveContactPrompt({
    ...baseInput,
    ...overrides,
    source:
      source === null
        ? null
        : source === undefined
          ? baseInput.source
          : ({ ...validSource, ...source } as ProactiveSourceSnapshot),
  });
}

describe("输入可见性与身份", () => {
  it("只渲染服务端筛选的可见来源、身份与玩家允许上下文", () => {
    const { system, user } = build();
    expect(system).toContain("服务端会把该角色有权看到的一份来源快照");
    expect(system).toContain("不能替皇上决定");
    expect(user).toContain("顾惜珠");
    expect(user).toContain("户部 · 主事");
    expect(user).toContain("掌钱粮账目");
    expect(user).toContain("浙江水患");
    expect(user).toContain("[玩家偏好] 可在浙江赈济一事上主动说一句。");
    expect(user).toContain("玩家偏好：最近可谈赈济，但不要催问进度。");
  });

  it("来源分类只是形状说明，服务端筛选责任与不扩权写入提示词", () => {
    const { user } = build();
    expect(user).toContain("分类标签不是授权证明");
    expect(user).toContain("服务端筛选");
    expect(user).toContain("不要据标签扩展可见范围");
  });

  it("内容尺度与两条安全底线进入提示词", () => {
    const { user } = build({ identity: { ...baseInput.identity, scale: "亲密" } });
    expect(user).toContain("内容尺度：亲密");
    for (const line of PROACTIVE_SAFETY_LINES) expect(user).toContain(line);
  });

  it("顶层未知字段（其他聊天/心声/会议材料/导演旁白/未授权记忆）拒绝，不静默混入", () => {
    expect(() =>
      buildProactiveContactPrompt({
        ...baseInput,
        otherChat: "其他角色私聊",
        innerVoice: "他人心声",
        meetingMaterial: "会议私密材料",
        directorNote: "导演旁白",
        unauthorizedMemory: "未授权记忆",
      } as never),
    ).toThrow(ProactiveContactInputError);
  });

  it("伪造来源 kind/status 拒绝；撤销来源不渲染其原文", () => {
    expect(() => prepareProactiveContact({ ...baseInput, source: { ...validSource, kind: "meeting" as never } })).toThrow(
      ProactiveContactInputError,
    );
    expect(() => prepareProactiveContact({ ...baseInput, source: { ...validSource, status: "private" as never } })).toThrow(
      ProactiveContactInputError,
    );
    const revoked = prepareProactiveContact({
      ...baseInput,
      source: { ...validSource, status: "revoked", text: "这是撤销来源的私密原文" },
    });
    expect(revoked).toEqual({ kind: "skip", reason: "source_revoked" });
    expect("prompt" in revoked).toBe(false);
  });
});

describe("调用前 fail-closed 门禁（输入前，不构造 prompt）", () => {
  it("同一有效来源仅切换玩家开关：true→ready；false→skip 且无 prompt", () => {
    const ready = prepareProactiveContact(baseInput);
    expect(ready.kind).toBe("ready");
    if (ready.kind === "ready") expect(ready.prompt.user).toContain("浙江水患");

    const disabled = prepareProactiveContact({
      ...baseInput,
      player: { ...baseInput.player, allowsContact: false },
    });
    expect(disabled).toEqual({ kind: "skip", reason: "player_disabled" });
    expect("prompt" in disabled).toBe(false);
  });

  it("来源缺失/撤销/冲突/空正文返回明确 skip，且不构造 prompt", () => {
    expect(prepareProactiveContact({ ...baseInput, source: null })).toEqual({ kind: "skip", reason: "source_missing" });
    expect(prepareProactiveContact({ ...baseInput, source: { ...validSource, status: "missing" } })).toEqual({
      kind: "skip",
      reason: "source_missing",
    });
    expect(prepareProactiveContact({ ...baseInput, source: { ...validSource, status: "revoked" } })).toEqual({
      kind: "skip",
      reason: "source_revoked",
    });
    expect(prepareProactiveContact({ ...baseInput, source: { ...validSource, status: "conflicting" } })).toEqual({
      kind: "skip",
      reason: "source_conflicting",
    });
    expect(prepareProactiveContact({ ...baseInput, source: { ...validSource, text: "   " } })).toEqual({
      kind: "skip",
      reason: "source_empty",
    });
    expect(prepareProactiveContact({ ...baseInput, source: { ...validSource, sourceRef: "   \t\n" } })).toEqual({
      kind: "skip",
      reason: "source_ref_empty",
    });
    for (const result of [
      prepareProactiveContact({ ...baseInput, source: null }),
      prepareProactiveContact({ ...baseInput, source: { ...validSource, status: "revoked" } }),
      prepareProactiveContact({ ...baseInput, source: { ...validSource, text: "" } }),
      prepareProactiveContact({ ...baseInput, source: { ...validSource, sourceRef: "  " } }),
    ]) {
      expect("prompt" in result).toBe(false);
    }
  });

  it("有效来源正文非空但 sourceRef 纯空白：skip 且无 prompt，builder 抛错", () => {
    const gate = prepareProactiveContact({ ...baseInput, source: { ...validSource, sourceRef: "\n\t  " } });
    expect(gate).toEqual({ kind: "skip", reason: "source_ref_empty" });
    expect("prompt" in gate).toBe(false);
    expect(() =>
      buildProactiveContactPrompt({ ...baseInput, source: { ...validSource, sourceRef: "" } }),
    ).toThrow(ProactiveContactSkippedError);
  });

  it("builder 对 skip 输入抛 ProactiveContactSkippedError，不返回 prompt", () => {
    expect(() =>
      buildProactiveContactPrompt({ ...baseInput, player: { ...baseInput.player, allowsContact: false } }),
    ).toThrow(ProactiveContactSkippedError);
    expect(() => buildProactiveContactPrompt({ ...baseInput, source: null })).toThrow(ProactiveContactSkippedError);
  });

  it("未来在途变化：同一输入先 ready，开关关闭或来源撤销后重跑门禁必须 skip", () => {
    // 本 PR 不实现服务；此测试只固定“投递前必须重新过门禁”的纯函数语义。
    expect(prepareProactiveContact(baseInput).kind).toBe("ready");
    expect(
      prepareProactiveContact({ ...baseInput, player: { ...baseInput.player, allowsContact: false } }),
    ).toEqual({ kind: "skip", reason: "player_disabled" });
    expect(
      prepareProactiveContact({ ...baseInput, source: { ...validSource, status: "revoked" } }),
    ).toEqual({ kind: "skip", reason: "source_revoked" });
  });
});

describe("来源可见性与相关性（相关性仍待产品裁决）", () => {
  it("本职工作无关的来源不自动被门禁/提示词当成联系理由，需产品后续裁决", () => {
    const unrelated = build({}, { kind: "public_event", text: "兵部奏：北虏犯边，请调京营。" });
    expect(unrelated.user).toContain("兵部奏：北虏犯边");
    // 本任务不实现来源相关性判定；输出候选仍由提示词要求模型 skip，服务端后续仍需裁决。
    expect(parseProactiveContactOutput(JSON.stringify({ shouldContact: false, message: "" })).shouldContact).toBe(false);
  });

  it("玩家拒绝的 skip 是输入前门禁结果，不依赖模型输出 shouldContact", () => {
    const gate = prepareProactiveContact({
      ...baseInput,
      player: { ...baseInput.player, allowsContact: false },
    });
    expect(gate).toEqual({ kind: "skip", reason: "player_disabled" });
    // 门禁不调用解析器；即使解析器能接受 false 输出，也不是授权来源。
    expect(parseProactiveContactOutput(JSON.stringify({ shouldContact: false, message: "" })).shouldContact).toBe(false);
  });
});

describe("发送时的角色边界", () => {
  it("可自然建议/关切/追问，但不能代玩家决定、执行、创建旨意、改世界、编造事实", () => {
    const { user } = build();
    expect(user).toContain("可以自然提出建议、表达关切或追问");
    expect(user).toContain("不替皇上决定");
    expect(user).toContain("不发号施令");
    expect(user).toContain("不声称已经执行");
    expect(user).toContain("不创建旨意/提案");
    expect(user).toContain("不推进回合");
    expect(user).toContain("不改变世界或数值");
    expect(user).toContain("不得编造来源没有的人名、数字、日期、职责、事件");
    expect(user).toContain("不得引用其他角色私聊、他人心声、会议私密材料、导演旁白、未授权记忆");
  });

  it("消息不是系统通知/事实公报，不声称已发出或已联系", () => {
    const { user } = build();
    expect(user).toContain("不是系统通知、不是事实公报");
    expect(user).toContain("不得声称已经发出或已经联系");
  });

  it("不讨论产品待定的开关/频率/投递/模型行/调度", () => {
    const { user } = build();
    expect(user).toContain("不讨论默认开关、频率、投递样式、模型行或调度");
    expect(user).toContain("这些由产品/主理裁决");
  });
});

describe("最小输出 schema（只保证结构）", () => {
  it("合法发送 fixture 可解析；首尾空白 trim 后保留正文", () => {
    const parsed = parseProactiveContactOutput(JSON.stringify(validOutput));
    expect(parsed).toEqual(validOutput);
    expect(
      parseProactiveContactOutput(
        JSON.stringify({ shouldContact: true, message: "  臣见浙江水患未平，想问陛下是否先拨一笔赈银应急？  " }),
      ).message,
    ).toBe(validOutput.message);
  });

  it("只含 shouldContact/message；多余投递/工作流字段拒绝", () => {
    expect(Object.keys(proactiveContactOutputSchema.shape).sort()).toEqual(["message", "shouldContact"]);
    expect(() =>
      parseProactiveContactOutput(JSON.stringify({ ...validOutput, delivered: true, workflowId: "w" })),
    ).toThrow(ProactiveContactOutputError);
  });

  it("true→空消息、false→非空消息、超长消息、非法 JSON 均拒绝；false+纯空白 message 规范化为空字符串", () => {
    expect(() => parseProactiveContactOutput(JSON.stringify({ shouldContact: true, message: "   " }))).toThrow(
      ProactiveContactOutputError,
    );
    expect(parseProactiveContactOutput(JSON.stringify({ shouldContact: false, message: "   \n\t" }))).toEqual({
      shouldContact: false,
      message: "",
    });
    expect(() => parseProactiveContactOutput(JSON.stringify({ shouldContact: false, message: "不应发送" }))).toThrow(
      ProactiveContactOutputError,
    );
    expect(() =>
      parseProactiveContactOutput(
        JSON.stringify({ shouldContact: true, message: "字".repeat(PROACTIVE_MESSAGE_MAX + 1) }),
      ),
    ).toThrow(ProactiveContactOutputError);
    expect(() => parseProactiveContactOutput("not json sk-live-SECRET")).toThrow(ProactiveContactOutputError);
  });

  it("schema 只保证结构，不能阻止模型编造数字/事实（已知限制）", () => {
    const fabricated = {
      shouldContact: true,
      message: "臣请陛下即拨银十万两，三日内发往浙江。", // 来源并未出现这个数字/期限
    };
    // 这是记录提示词/解析器的限制，不是语义验收通过；服务端/玩家仍需核对。
    expect(parseProactiveContactOutput(JSON.stringify(fabricated)).message).toContain("十万两");
  });

  it("解析失败给安全提示，不含模型原文", () => {
    try {
      parseProactiveContactOutput("not json sk-live-SECRET");
      throw new Error("应当抛错");
    } catch (error) {
      expect(error).toBeInstanceOf(ProactiveContactOutputError);
      expect((error as Error).message).toBe("模型返回的主动联系结果格式不合法，本次不发送");
      expect((error as Error).message).not.toContain("sk-live-SECRET");
    }
  });
});
