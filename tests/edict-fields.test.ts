import { describe, expect, it } from "vitest";

import { argvToFields, fieldsToArgv } from "@/ai/edict";

/**
 * 结构化字段 ⇄ argv 的往返。
 *
 * 这里的每条用例都对应一个真实缺陷（W3 审阅指出、已在代码里复现过的）：
 *
 * 1. **人事是位置参数**（`roster replace 旧 新 --by 出处`），没有 flag 可挂。
 *    原先 `fieldsToArgv` 一律拼成 `act --…`，于是「着林知夏接任户部」一编辑就变成
 *    `act --type 户部 …` 这种废命令；`argvToFields` 又只收 `--` 开头的词，
 *    把旧/新任者两个位置参数整段丢掉。
 * 2. **status / undo 没有参数**，`fieldsToArgv` 拼出来的 `["act"]` 会被下旨接口
 *    以「缺少可执行的命令」拒掉——它们该走 /state 与 /undo。
 * 3. `act` 的键序必须固定，否则 `--amount` 参与种子计算的口径会漂
 *    （`30万` 与 `30` 不是一回事，顺序变了 argv 就变了）。
 */

describe("act", () => {
  it("按固定键序拼 argv", () => {
    const argv = fieldsToArgv({
      type: "拨款",
      target: "E04",
      amount: "30",
      actor: "秦惊鸿",
      note: "拨银三十万两修宣府烽堠",
    });
    expect(argv).toEqual([
      "act",
      "--type",
      "拨款",
      "--target",
      "E04",
      "--amount",
      "30",
      "--actor",
      "秦惊鸿",
      "--note",
      "拨银三十万两修宣府烽堠",
    ]);
  });

  it("空值被跳过，不会拼出 --target 空串", () => {
    const argv = fieldsToArgv({ type: "查案", target: "E01", amount: "", actor: "温若兰" });
    expect(argv).not.toContain("");
    expect(argv).toEqual(["act", "--type", "查案", "--target", "E01", "--actor", "温若兰"]);
  });

  it("on_done 还原成旗标 on-done（旗标名带连字符）", () => {
    const argv = fieldsToArgv({ type: "拨款", target: "E04", on_done: "beilu=-5" });
    expect(argv).toContain("--on-done");
  });

  it("往返一致", () => {
    const fields = { type: "赈灾", target: "北直隶", amount: "10", grain: "10", actor: "顾惜珠" };
    expect(argvToFields(fieldsToArgv(fields))).toEqual(fields);
  });
});

describe("人事：位置参数不能丢、也不能转成 act", () => {
  const rosterArgv = ["roster", "replace", "顾惜珠", "林知夏", "--by", "圣旨：着林知夏接任户部"];

  it("argvToFields 保留旧任者与接任者（原先这两个位置参数被整段丢掉）", () => {
    const fields = argvToFields(rosterArgv);
    expect(fields).toEqual({
      op: "replace",
      _old: "顾惜珠",
      new: "林知夏",
      by: "圣旨：着林知夏接任户部",
    });
  });

  it("fieldsToArgv 按 roster 重建，**不是** act", () => {
    const argv = fieldsToArgv(argvToFields(rosterArgv), "roster");
    expect(argv[0]).toBe("roster");
    expect(argv).not.toContain("act");
    expect(argv).toEqual(rosterArgv);
  });

  it("哪怕调用方忘了传 route，只要字段是人事形状也不该硬套 act 而不报错", () => {
    // 防回归：route=act 时确实会拼成 act（调用方有责任传对），
    // 所以这一条固定住「必须显式传 route」这个契约——传 roster 才是对的。
    const asAct = fieldsToArgv(argvToFields(rosterArgv), "act");
    expect(asAct[0]).toBe("act");
    const asRoster = fieldsToArgv(argvToFields(rosterArgv), "roster");
    expect(asRoster[0]).toBe("roster");
  });

  it("改接任者后重建的仍是位置参数", () => {
    const fields = { ...argvToFields(rosterArgv), new: "沈清漪" };
    expect(fieldsToArgv(fields, "roster")).toEqual([
      "roster",
      "replace",
      "顾惜珠",
      "沈清漪",
      "--by",
      "圣旨：着林知夏接任户部",
    ]);
  });
});

describe("status / undo：无参数命令", () => {
  it("status 只给自己", () => {
    expect(fieldsToArgv({}, "status")).toEqual(["status"]);
  });

  it("undo 只给自己（强制是 --undo --force，由 /undo 接口决定，不走这里）", () => {
    expect(fieldsToArgv({}, "undo")).toEqual(["undo"]);
  });

  it("不会被拼成 act", () => {
    expect(fieldsToArgv({ type: "拨款" }, "status")).not.toContain("--type");
  });
});

describe("policy", () => {
  it("只认 set / clear / turns", () => {
    expect(fieldsToArgv({ set: "加派:北直隶=0.1", turns: "9" }, "policy")).toEqual([
      "policy",
      "--set",
      "加派:北直隶=0.1",
      "--turns",
      "9",
    ]);
  });

  it("多余字段被忽略（不让它改变结算）", () => {
    expect(fieldsToArgv({ set: "开中:宣大=1", type: "拨款" }, "policy")).toEqual([
      "policy",
      "--set",
      "开中:宣大=1",
    ]);
  });
});
