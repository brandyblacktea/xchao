/**
 * T07 第二切片第三轮（R7 金额单位 + R8 主办人）纯函数单测。
 *
 * 契约：spec/执行契约_T07第二切片_R7-R10修订_2026-11-01.md §1、§2。
 * 只测 buildExecutablePayload / liangToWanliang 与 story-interpret 提示词，不连库、不调引擎。
 */

import { describe, expect, it } from "vitest";

import {
  buildExecutablePayload,
  decimalShiftRight,
  liangToWanliang,
  PAYLOAD_MESSAGES,
} from "@/lib/workflow/payload";
import { buildStoryInterpretPrompt } from "@/prompts/story-interpret";

const BASE = { summary: "治理摘要", target: null, details: "拟办细节" };

function ok(result: ReturnType<typeof buildExecutablePayload>) {
  if (!result.ok) throw new Error(`${result.errorCode}: ${result.message}`);
  return result;
}

function err(result: ReturnType<typeof buildExecutablePayload>) {
  if (result.ok) throw new Error("应当失败但构建成功");
  return result;
}

describe("R7 · 两→万两精确十进制移位（禁止浮点/科学计数）", () => {
  it("50 两 → 0.005、1000 两 → 0.1、10000 两 → 1（契约表格逐条）", () => {
    expect(liangToWanliang("50")).toBe("0.005");
    expect(liangToWanliang("1000")).toBe("0.1");
    expect(liangToWanliang("10000")).toBe("1");
    // 边界与小数：不得出现 1e-3 / 0.30000000000000004 这类形态
    expect(liangToWanliang("1500")).toBe("0.15");
    expect(liangToWanliang("1")).toBe("0.0001");
    expect(liangToWanliang("1000.5")).toBe("0.10005");
    expect(liangToWanliang("0005")).toBe("0.0005");
    expect(decimalShiftRight("100000000", 4)).toBe("10000");
    for (const out of ["0.005", "0.1", "0.15", "0.0001"]) {
      expect(out).not.toMatch(/e/i);
    }
  });

  it("拨款 1000 两：argv 用引擎万两 0.1，预览同时写清玩家输入与引擎金额", () => {
    const res = ok(
      buildExecutablePayload(BASE, {
        kind: "edict_act",
        type: "拨款",
        target: " 河工 ",
        amount: "1000",
        amount_unit: "两",
        actor: " 沈清漪 ",
        note: "拨银一千两",
      }),
    );
    expect(res.kind).toBe("edict");
    expect(res.preview.argv).toEqual([
      "act",
      "--type",
      "拨款",
      "--target",
      "河工",
      "--amount",
      "0.1",
      "--actor",
      "沈清漪",
    ]);
    expect(res.preview.input).toEqual({ amount: "1000", unit: "两" });
    expect(res.preview.engine).toEqual({ amount: "0.1", unit: "万两" });
    expect(res.preview.actor).toBe("沈清漪");
    expect(res.preview.actorSource).toBe("payload");
    expect(res.preview.text).toBe("拨款：对象 河工；玩家输入 1000 两；引擎金额 0.1 万两；主办 沈清漪");
    expect(res.preview.notes?.join("")).toContain("1000 两 = 引擎 0.1 万两");
    // 摘要保留；写入归一化 proposal
    expect(res.actionPayload.summary).toBe("治理摘要");
    expect(res.actionPayload.details).toBe("拟办细节");
    expect(res.actionPayload.target).toBe("河工");
    expect(res.actionPayload.argv).toEqual(res.preview.argv);
    expect(res.actionPayload.proposal).toEqual({
      kind: "edict_act",
      type: "拨款",
      target: "河工",
      amount: "1000",
      amount_unit: "两",
      actor: "沈清漪",
      note: "拨银一千两",
    });
  });

  it("赏赐 50 两 → 引擎 0.005 万两（保留小数，不扩大成 50 万两）", () => {
    const res = ok(
      buildExecutablePayload(BASE, {
        kind: "edict_act",
        type: "赏赐",
        target: "沈清漪",
        amount: "50",
        amount_unit: "两",
      }),
    );
    expect(res.preview.argv).toEqual(["act", "--type", "赏赐", "--target", "沈清漪", "--amount", "0.005"]);
    expect(res.preview.input).toEqual({ amount: "50", unit: "两" });
    expect(res.preview.engine).toEqual({ amount: "0.005", unit: "万两" });
    expect(res.preview.text).toBe("赏赐：对象 沈清漪；玩家输入 50 两；引擎金额 0.005 万两；主办 由引擎按出处默认（未指定）");
    const notes = res.preview.notes?.join("") ?? "";
    expect(notes).toContain("0.1 万两进位/结转");
    expect(notes).not.toContain("50 万两");
  });

  it("10000 两 / 1 万两 均得到引擎 1；数字输入归一化为字符串", () => {
    const fromLiang = ok(
      buildExecutablePayload(BASE, {
        kind: "edict_act",
        type: "赏赐",
        target: "沈清漪",
        amount: 10000,
        amount_unit: "两",
        actor: "温若兰",
      }),
    );
    expect(fromLiang.preview.engine).toEqual({ amount: "1", unit: "万两" });
    expect(fromLiang.preview.input).toEqual({ amount: "10000", unit: "两" });
    expect(fromLiang.preview.argv!).toContain("--actor");
    expect(fromLiang.preview.argv!.at(-1)).toBe("温若兰");

    const fromWan = ok(
      buildExecutablePayload(BASE, {
        kind: "edict_act",
        type: "赏赐",
        target: "沈清漪",
        amount: "1",
        amount_unit: "万两",
        actor: "温若兰",
      }),
    );
    expect(fromWan.preview.argv).toEqual([
      "act",
      "--type",
      "赏赐",
      "--target",
      "沈清漪",
      "--amount",
      "1",
      "--actor",
      "温若兰",
    ]);
    expect(fromWan.preview.input).toEqual({ amount: "1", unit: "万两" });
    expect(fromWan.preview.engine).toEqual({ amount: "1", unit: "万两" });
    expect(fromWan.preview.actorSource).toBe("payload");
  });

  it("金额输入必须是 >0 十进制：负数/0/指数/NaN/空/单位混写一律 PAYLOAD_INVALID", () => {
    const badAmounts: unknown[] = [
      -5,
      -0.1,
      0,
      "0",
      "0.00",
      "",
      "   ",
      "abc",
      "1e3",
      "1e-3",
      "12万",
      "1.5两",
      "1000两",
      "0.1万",
      NaN,
      Infinity,
      true,
      [],
      {},
    ];
    for (const amount of badAmounts) {
      const res = err(
        buildExecutablePayload(BASE, {
          kind: "edict_act",
          type: "赏赐",
          target: "沈清漪",
          amount,
          amount_unit: "两",
        }),
      );
      expect(res.errorCode, `amount=${String(amount)}`).toBe("PAYLOAD_INVALID");
    }
  });

  it("amount 缺失（拨款/赏赐必填）→ INCOMPLETE missing [\"amount\"]；查案可省", () => {
    for (const type of ["拨款", "赏赐"] as const) {
      const res = err(
        buildExecutablePayload(BASE, { kind: "edict_act", type, target: "户部", amount: null, amount_unit: "两" }),
      );
      expect(res.errorCode).toBe("PAYLOAD_INCOMPLETE");
      expect(res.missing).toEqual(["amount"]);
      expect(res.message).toBe(PAYLOAD_MESSAGES.MISSING_AMOUNT);
    }

    const chaan = ok(
      buildExecutablePayload(BASE, {
        kind: "edict_act",
        type: "查案",
        target: "贪墨案",
        actor: "沈清漪",
      }),
    );
    expect(chaan.preview.argv).toEqual(["act", "--type", "查案", "--target", "贪墨案", "--actor", "沈清漪"]);
    expect(chaan.preview.input).toBeUndefined();
    expect(chaan.preview.engine).toBeUndefined();
    expect(chaan.preview.text).toBe("查案：对象 贪墨案；未指定金额；主办 沈清漪");
    expect(chaan.actionPayload.proposal).toMatchObject({ amount: null, amount_unit: null });
  });

  it("amount 有但单位缺失/歧义（null、空、\"万\"、\"元\"）→ INCOMPLETE missing [\"amount_unit\"]，绝不猜", () => {
    for (const amount_unit of [undefined, null, "", "   ", "万", "元", "万両", 10000]) {
      const res = err(
        buildExecutablePayload(BASE, {
          kind: "edict_act",
          type: "赏赐",
          target: "沈清漪",
          amount: "50",
          amount_unit,
        }),
      );
      expect(res.errorCode, `unit=${String(amount_unit)}`).toBe("PAYLOAD_INCOMPLETE");
      expect(res.missing).toEqual(["amount_unit"]);
      expect(res.message).toBe("金额单位不明确（两/万两）：请补充金额单位，系统不会猜测。");
    }
  });

  it("拨款/查案按引擎 0.1 万两精度：非 1000 两整数倍或 <0.1 万两 → PAYLOAD_INVALID", () => {
    const badForBokuan: Array<[unknown, string]> = [
      ["500", "两"], // 0.05 万两 < 0.1
      ["1500", "两"], // 0.15 万两 两位小数
      ["999", "两"], // 0.0999 万两
      ["1000.5", "两"], // 0.10005 万两
      ["0.05", "万两"], // < 0.1
      ["0.15", "万两"], // 两位小数
    ];
    for (const [amount, amount_unit] of badForBokuan) {
      const res = err(
        buildExecutablePayload(BASE, {
          kind: "edict_act",
          type: "拨款",
          target: "河工",
          amount,
          amount_unit,
          actor: "沈清漪",
        }),
      );
      expect(res.errorCode, `拨款 amount=${String(amount)} unit=${String(amount_unit)}`).toBe("PAYLOAD_INVALID");
      expect(res.message).toContain("0.1 万两精度");
    }
    // 查案给金额时同规则
    const chaanBad = err(
      buildExecutablePayload(BASE, {
        kind: "edict_act",
        type: "查案",
        target: "贪墨案",
        amount: "500",
        amount_unit: "两",
        actor: "沈清漪",
      }),
    );
    expect(chaanBad.errorCode).toBe("PAYLOAD_INVALID");

    // 1000 两整数倍合法
    for (const [amount, amount_unit] of [
      ["1000", "两"],
      ["2000", "两"],
      ["0.1", "万两"],
      ["1", "万两"],
    ] as const) {
      const res = ok(
        buildExecutablePayload(BASE, {
          kind: "edict_act",
          type: "拨款",
          target: "河工",
          amount,
          amount_unit,
          actor: "沈清漪",
        }),
      );
      expect(res.preview.engine?.unit).toBe("万两");
    }

    // 赏赐不受 r1 精度限制（50 两合法）
    const shang50 = ok(
      buildExecutablePayload(BASE, { kind: "edict_act", type: "赏赐", target: "沈清漪", amount: "50", amount_unit: "两" }),
    );
    expect(shang50.preview.engine?.amount).toBe("0.005");
  });
});

describe("R8 · 主办人 actor", () => {
  it("拨款/查案缺 actor → INCOMPLETE missing [\"actor\"]，文案逐字一致", () => {
    for (const type of ["拨款", "查案"] as const) {
      const res = err(
        buildExecutablePayload(BASE, {
          kind: "edict_act",
          type,
          target: type === "拨款" ? "河工" : "贪墨案",
          ...(type === "拨款" ? { amount: "1000", amount_unit: "两" } : {}),
        }),
      );
      expect(res.errorCode).toBe("PAYLOAD_INCOMPLETE");
      expect(res.missing).toEqual(["actor"]);
      expect(res.message).toBe("尚无明确主办人：请补充主办大臣，系统不会猜测。");
    }
  });

  it("赏赐缺 actor：预览 actor=null、actorSource=engine_default、argv 不带 --actor，不猜人名", () => {
    const res = ok(
      buildExecutablePayload(BASE, {
        kind: "edict_act",
        type: "赏赐",
        target: "沈清漪",
        amount: "1000",
        amount_unit: "两",
        actor: null,
      }),
    );
    expect(res.preview.argv).toEqual(["act", "--type", "赏赐", "--target", "沈清漪", "--amount", "0.1"]);
    expect(res.preview.actor).toBeNull();
    expect(res.preview.actorSource).toBe("engine_default");
    expect(res.preview.notes?.join("")).toContain("主办人由引擎按出处默认：内帑→管内帑者，太仓→户部");
    expect(res.preview.text).toContain("主办 由引擎按出处默认（未指定）");
  });

  it("actor 规则：trim、不以 - 开头、≤40、非字符串 → PAYLOAD_INVALID", () => {
    const cases: unknown[] = ["-force", "--actor=x", 123, {}, [], "字".repeat(41)];
    for (const actor of cases) {
      const res = err(
        buildExecutablePayload(BASE, {
          kind: "edict_act",
          type: "赏赐",
          target: "沈清漪",
          amount: "50",
          amount_unit: "两",
          actor,
        }),
      );
      expect(res.errorCode, `actor=${String(actor)}`).toBe("PAYLOAD_INVALID");
    }
    // 恰好 40 字合法
    const actor40 = "字".repeat(40);
    const ok40 = ok(
      buildExecutablePayload(BASE, {
        kind: "edict_act",
        type: "赏赐",
        target: "沈清漪",
        amount: "50",
        amount_unit: "两",
        actor: ` ${actor40} `,
      }),
    );
    expect(ok40.preview.actor).toBe(actor40);
  });
});

describe("R8 · 既有 argv 路径同样校验必要参数（引擎万两，不二次换算）", () => {
  it("拨款 argv 带 actor：接受并返回 engine/actor 预览；金额按万两解释", () => {
    const argv = ["act", "--type", "拨款", "--target", "户部", "--amount", "0.1", "--actor", "温若兰"];
    const res = ok(buildExecutablePayload({ summary: "旧载荷", argv }));
    expect(res.kind).toBe("edict");
    expect(res.preview.argv).toEqual(argv);
    expect(res.preview.engine).toEqual({ amount: "0.1", unit: "万两" });
    expect(res.preview.input).toBeUndefined();
    expect(res.preview.actor).toBe("温若兰");
    expect(res.preview.actorSource).toBe("argv");
    expect(res.preview.text).toBe("拨款：对象 户部；引擎金额 0.1 万两；主办 温若兰");
    expect(res.actionPayload.argv).toEqual(argv);
  });

  it("既有 argv 缺 actor（拨款/查案）→ INCOMPLETE；赏赐缺 actor → engine_default", () => {
    const bokuan = err(
      buildExecutablePayload({ argv: ["act", "--type", "拨款", "--target", "户部", "--amount", "0.1"] }),
    );
    expect(bokuan.errorCode).toBe("PAYLOAD_INCOMPLETE");
    expect(bokuan.missing).toEqual(["actor"]);

    const chaan = err(
      buildExecutablePayload({ argv: ["act", "--type", "查案", "--target", "贪墨案", "--amount", "0.1"] }),
    );
    expect(chaan.errorCode).toBe("PAYLOAD_INCOMPLETE");
    expect(chaan.missing).toEqual(["actor"]);

    const shang = ok(
      buildExecutablePayload({ argv: ["act", "--type", "赏赐", "--target", "沈清漪", "--amount", "0.1"] }),
    );
    expect(shang.preview.actor).toBeNull();
    expect(shang.preview.actorSource).toBe("engine_default");
  });

  it("既有 argv 缺 target/amount → INCOMPLETE；金额非法/精度不合法 → INVALID", () => {
    const noTarget = err(
      buildExecutablePayload({ argv: ["act", "--type", "拨款", "--amount", "0.1", "--actor", "温若兰"] }),
    );
    expect(noTarget.missing).toEqual(["target"]);

    const noAmount = err(
      buildExecutablePayload({ argv: ["act", "--type", "拨款", "--target", "户部", "--actor", "温若兰"] }),
    );
    expect(noAmount.errorCode).toBe("PAYLOAD_INCOMPLETE");
    expect(noAmount.missing).toEqual(["amount"]);

    for (const amount of ["0", "-1", "abc", "1e3", "12万"]) {
      const bad = err(
        buildExecutablePayload({
          argv: ["act", "--type", "拨款", "--target", "户部", "--amount", amount, "--actor", "温若兰"],
        }),
      );
      expect(bad.errorCode, `amount=${amount}`).toBe("PAYLOAD_INVALID");
    }
    for (const amount of ["0.05", "0.15"]) {
      const bad = err(
        buildExecutablePayload({
          argv: ["act", "--type", "拨款", "--target", "户部", "--amount", amount, "--actor", "温若兰"],
        }),
      );
      expect(bad.errorCode, `amount=${amount}`).toBe("PAYLOAD_INVALID");
    }

    // 查案金额可选：给了就必须合法；不给则接受
    const chaanNoAmount = ok(
      buildExecutablePayload({ argv: ["act", "--type", "查案", "--target", "贪墨案", "--actor", "温若兰"] }),
    );
    expect(chaanNoAmount.preview.engine).toBeUndefined();
  });

  it("既有 argv 的 act 类型必须在支持三类；不支持类型 UNSUPPORTED，乱写类型 INVALID", () => {
    const unsupported = err(
      buildExecutablePayload({ argv: ["act", "--type", "任免", "--target", "严嵩", "--amount", "1", "--actor", "温若兰"] }),
    );
    expect(unsupported.errorCode).toBe("PAYLOAD_UNSUPPORTED");
    expect(unsupported.message).toBe("本切片暂不支持「任免」类动作；当前支持：拨款、赏赐、查案。");

    const bad = err(
      buildExecutablePayload({ argv: ["act", "--type", "xyz", "--target", "户部", "--amount", "1", "--actor", "温若兰"] }),
    );
    expect(bad.errorCode).toBe("PAYLOAD_INVALID");
  });

  it("非 act 既有 argv（open 等）与 ops 路径保持原行为", () => {
    const plan = JSON.stringify({ title: "测试", ops: [{ op: "story" }] });
    const open = ok(buildExecutablePayload({ argv: ["open", "--plan", plan] }));
    expect(open.kind).toBe("edict");
    expect(open.preview.text).toBe("开放旨意：测试");

    const ops = ok(buildExecutablePayload({ summary: "组织", ops: [{ op: "enable-org-ext" }] }));
    expect(ops.kind).toBe("apply");

    const both = err(buildExecutablePayload({ argv: ["open"], ops: [{ op: "enable-org-ext" }] }));
    expect(both.errorCode).toBe("PAYLOAD_INVALID");
  });

  it("显式提案覆盖旧 argv：改金额/单位/主办人必须重建生效", () => {
    const oldArgv = ["act", "--type", "拨款", "--target", "户部", "--amount", "0.1", "--actor", "温若兰"];
    const overridden = ok(
      buildExecutablePayload(
        { summary: "旧摘要", argv: oldArgv },
        { kind: "edict_act", type: "拨款", target: "户部", amount: "2000", amount_unit: "两", actor: "沈清漪" },
      ),
    );
    expect(overridden.preview.argv).toEqual([
      "act",
      "--type",
      "拨款",
      "--target",
      "户部",
      "--amount",
      "0.2",
      "--actor",
      "沈清漪",
    ]);
    expect(overridden.actionPayload.summary).toBe("旧摘要");
    expect(overridden.actionPayload.proposal).toMatchObject({ amount: "2000", amount_unit: "两", actor: "沈清漪" });
  });
});

describe("R7/R8 · story-interpret 提示词输出新字段并写明不猜规则", () => {
  it("提示词包含 amount/amount_unit/actor 字段与单位、台词推断禁令", () => {
    const { user } = buildStoryInterpretPrompt({ speechText: "赏沈清漪银五十两" });
    expect(user).toContain("amount");
    expect(user).toContain("amount_unit");
    expect(user).toContain("actor");
    expect(user).toContain("只能是 '两' 或 '万两'");
    expect(user).toContain("不得把「赏银」自行推断为万两");
    expect(user).toContain("actor 只在台词明确点名经办大臣时填姓名");
    expect(user).toContain("台词没有出现的金额、人物、机构一律填 null");
  });
});
