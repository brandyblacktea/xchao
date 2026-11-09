import { execSync } from "node:child_process";
import { describe, expect, it } from "vitest";

import {
  ALLOWED_EDICT_COMMANDS,
  parseZhArgvStrict,
  ZH_FIXED_BY,
  ZH_VALID_KINDS,
  ZH_VALID_PROVS,
} from "@/engine-client/argv-whitelist";
import { PlayerFacingError } from "@/lib/api-error";
import { getOrgModule, listOrgModules } from "@/lib/org-ops/registry";
import { zonghuiModule } from "@/lib/org-ops/zonghui";
import { buildExecutablePayload } from "@/lib/workflow/payload";

describe("T07 组织经营：总会（zh）封闭白名单与纯函数载荷构建", () => {
  it("省名常数 ZH_VALID_PROVS 与 Python 引擎 sim.PROVS 逐字对照完全一致", () => {
    const raw = execSync(
      'python3 -c "import sim, json; print(json.dumps(sim.PROVS, ensure_ascii=False))"',
      { encoding: "utf8" },
    );
    const engineProvs = JSON.parse(raw.trim());
    expect(ZH_VALID_PROVS).toEqual(engineProvs);
  });

  it("ALLOWED_EDICT_COMMANDS 严禁包含 zh（组织命令另走登记表）", () => {
    expect(ALLOWED_EDICT_COMMANDS.has("zh")).toBe(false);
  });

  it("登记表静态字段完整且仅保留现在用得到的字段", () => {
    const modules = listOrgModules();
    expect(modules.length).toBeGreaterThanOrEqual(1);

    const zh = getOrgModule("zonghui");
    expect(zh).toBeDefined();
    expect(zh!.id).toBe("zonghui");
    expect(zh!.engineVerb).toBe("zh");
    expect(typeof zh!.isEnabled).toBe("function");
    expect(typeof zh!.summarize).toBe("function");
    expect(typeof zh!.promptHint).toBe("string");
    expect(zh!.promptHint.length).toBeGreaterThan(0);

    // 检查世界状态开启与关闭
    expect(zh!.isEnabled({})).toBe(false);
    expect(zh!.isEnabled({ zh: { cash: 10 } })).toBe(true);

    // 摘要测试
    expect(zh!.summarize({})).toContain("总会功能未开启");
    const summary = zh!.summarize({
      zh: {
        cash: 10.5,
        reserve: 5.2,
        assets: [{ id: "Z01" }],
        pipe: [{ id: "Q01" }],
        leases: [{ id: "L01" }],
      },
    });
    expect(summary).toContain("银库 10.5 万两");
    expect(summary).toContain("储备金 5.2 万两");
    expect(summary).toContain("持有资产 1 处");
    expect(summary).toContain("在办工程 1 项");
    expect(summary).toContain("生效租约 1 份");

    // 检查已注册操作的定义
    const opKeys = zh!.ops.map((o) => o.key);
    expect(opKeys).toEqual([
      "inject",
      "bid",
      "sell",
      "lease",
      "post",
      "co_invest",
      "co_divest",
    ]);
  });

  // ─────────────────────────────────────────────────────────────
  // 1. 五个 op 的构建与规范化（同输入同字节）
  // ─────────────────────────────────────────────────────────────

  describe("五个 op 的构建与规范化（同输入同字节）", () => {
    it("op 1: inject 注资（数额归一化、自动追加固定 --by）", () => {
      const res1 = parseZhArgvStrict(["zh", "inject", "10"]);
      expect(res1.canonicalArgv).toEqual(["zh", "inject", "10", "--by", ZH_FIXED_BY]);

      const res2 = parseZhArgvStrict(["zh", "inject", "10.0万两"]);
      expect(res2.canonicalArgv).toEqual(["zh", "inject", "10.0", "--by", ZH_FIXED_BY]);

      // 同输入同字节
      const a = JSON.stringify(parseZhArgvStrict(["zh", "inject", "50"]).canonicalArgv);
      const b = JSON.stringify(parseZhArgvStrict(["zh", "inject", "50"]).canonicalArgv);
      expect(a).toBe(b);
    });

    it("op 2: bid 竞拍置产（名称限 12 字、数额、省名、类别、--open 明标）", () => {
      const res = parseZhArgvStrict([
        "zh",
        "bid",
        "通州货栈",
        "--need",
        "5.0",
        "--prov",
        "北直隶",
        "--kind",
        "货栈",
        "--open",
      ]);
      expect(res.canonicalArgv).toEqual([
        "zh",
        "bid",
        "通州货栈",
        "--need",
        "5.0",
        "--prov",
        "北直隶",
        "--kind",
        "货栈",
        "--open",
        "--by",
        ZH_FIXED_BY,
      ]);

      // 旗标乱序输入时输出规范化固定顺序
      const resPermuted = parseZhArgvStrict([
        "zh",
        "bid",
        "通州货栈",
        "--open",
        "--kind",
        "货栈",
        "--prov",
        "北直隶",
        "--need",
        "5.0",
      ]);
      expect(resPermuted.canonicalArgv).toEqual(res.canonicalArgv);
    });

    it("op 3: sell 卖股（股数、价银、--who 认购人）", () => {
      const res = parseZhArgvStrict([
        "zh",
        "sell",
        "10",
        "--need",
        "20.0",
        "--who",
        "晋商合投",
      ]);
      expect(res.canonicalArgv).toEqual([
        "zh",
        "sell",
        "10",
        "--need",
        "20.0",
        "--who",
        "晋商合投",
        "--by",
        ZH_FIXED_BY,
      ]);

      // 不带 who 时
      const resNoWho = parseZhArgvStrict(["zh", "sell", "5", "--need", "10.0"]);
      expect(resNoWho.canonicalArgv).toEqual(["zh", "sell", "5", "--need", "10.0", "--by", ZH_FIXED_BY]);
    });

    it("op 4: lease 招租（资产编号、底租、分成、承租对象、租期）", () => {
      const res = parseZhArgvStrict([
        "zh",
        "lease",
        "Z01",
        "--base",
        "1.5",
        "--share",
        "0.2",
        "--who",
        "大明商号",
        "--turns",
        "36",
      ]);
      expect(res.canonicalArgv).toEqual([
        "zh",
        "lease",
        "Z01",
        "--base",
        "1.5",
        "--share",
        "0.2",
        "--who",
        "大明商号",
        "--turns",
        "36",
        "--by",
        ZH_FIXED_BY,
      ]);
    });

    it("op 5: post 在拍张榜（仅接受在拍编号，禁止任何旗标）", () => {
      const res = parseZhArgvStrict(["zh", "post", "Q01"]);
      expect(res.canonicalArgv).toEqual(["zh", "post", "Q01", "--by", ZH_FIXED_BY]);
    });
  });

  // ─────────────────────────────────────────────────────────────
  // 2. 严格拦截测试（拒绝 load/rule/on/off/未知/注入/超长/越界）
  // ─────────────────────────────────────────────────────────────

  describe("严格拦截与防护守卫", () => {
    it("拒绝 load（涉文件路径，绝不开放）", () => {
      expect(() => parseZhArgvStrict(["zh", "load", "assets.json"])).toThrow(
        "zh load 命令涉及文件读取，严禁开放",
      );
    });

    it("拒绝 rule（改董事会规矩，另案处理）", () => {
      expect(() => parseZhArgvStrict(["zh", "rule", "set", "big", "10"])).toThrow(
        "zh rule 命令未开放",
      );
      expect(() => parseZhArgvStrict(["zh", "rule", "list"])).toThrow("zh rule 命令未开放");
    });

    it("拒绝 on / off / show 等非经营子命令", () => {
      expect(() => parseZhArgvStrict(["zh", "on"])).toThrow("zh on 命令未开放");
      expect(() => parseZhArgvStrict(["zh", "off"])).toThrow("zh off 命令未开放");
      expect(() => parseZhArgvStrict(["zh", "show"])).toThrow("zh show 命令未开放");
      expect(() => parseZhArgvStrict(["zh", "unknown_subcommand"])).toThrow("不允许的 zh 操作");
    });

    it("一律拒绝客户端/模型传入的 --by（防止伪造圣裁出处）", () => {
      expect(() => parseZhArgvStrict(["zh", "inject", "10", "--by", "恶意出处"])).toThrow(
        "--by 由服务端指定，不接受客户端传入",
      );
      expect(() => parseZhArgvStrict(["zh", "inject", "10", "--by=恶意出处"])).toThrow(
        "--by 由服务端指定，不接受客户端传入",
      );
    });

    it("拒绝重复旗标", () => {
      expect(() =>
        parseZhArgvStrict(["zh", "bid", "货栈", "--need", "5", "--need", "10"]),
      ).toThrow('旗标 "--need" 重复出现');
    });

    it("拒绝未知旗标", () => {
      expect(() =>
        parseZhArgvStrict(["zh", "bid", "货栈", "--need", "5", "--unknown", "val"]),
      ).toThrow('zh bid 不支持旗标 "--unknown"');
    });

    it("拒绝多余位置参数", () => {
      expect(() => parseZhArgvStrict(["zh", "inject", "10", "20"])).toThrow("必须且仅接受一个数额参数");
      expect(() => parseZhArgvStrict(["zh", "post", "Q01", "Q02"])).toThrow("必须且仅接受一个在拍编号参数");
    });

    it("拒绝名称超过 12 字或含控制字符或以 - 开头", () => {
      expect(() =>
        parseZhArgvStrict(["zh", "bid", "一二三四五六七八九十一二三", "--need", "5"]),
      ).toThrow("竞拍置产名称不得超过 12 字");

      expect(() =>
        parseZhArgvStrict(["zh", "bid", "-非法名称", "--need", "5"]),
      ).toThrow(/未知或非法旗标|不得以 "-" 开头/);

      expect(() =>
        parseZhArgvStrict(["zh", "bid", "换行\n名称", "--need", "5"]),
      ).toThrow("竞拍置产名称不得包含控制字符或换行");
    });

    it("拒绝 --who 超过 16 字或含控制字符与换行", () => {
      expect(() =>
        parseZhArgvStrict([
          "zh",
          "sell",
          "5",
          "--need",
          "10",
          "--who",
          "一二三四五六七八九十一二三四五六七",
        ]),
      ).toThrow("who 参数长度不得超过 16 字");

      expect(() =>
        parseZhArgvStrict([
          "zh",
          "sell",
          "5",
          "--need",
          "10",
          "--who",
          "合投\n外廷",
        ]),
      ).toThrow("who 参数不得包含控制字符或换行");

      expect(() =>
        parseZhArgvStrict([
          "zh",
          "sell",
          "5",
          "--need",
          "10",
          "--who",
          "合投\x00非法",
        ]),
      ).toThrow("who 参数不得包含控制字符或换行");
    });

    it("拒绝非法省名（仅允许 sim.PROVS 四省）", () => {
      expect(() =>
        parseZhArgvStrict(["zh", "bid", "货栈", "--need", "5", "--prov", "江南"]),
      ).toThrow("省名只有：北直隶、浙江、宣大、其余诸省");
    });

    it("拒绝非法类别（仅允许 货栈/铺面/码头地/仓房）", () => {
      expect(() =>
        parseZhArgvStrict(["zh", "bid", "货栈", "--need", "5", "--kind", "皇庄"]),
      ).toThrow("类型只有：货栈、铺面、码头地、仓房");
    });

    it("数额上下限严格按照引擎 _num 校验", () => {
      // inject: 0.1 ~ 1e5
      expect(() => parseZhArgvStrict(["zh", "inject", "0.05"])).toThrow("注资数额须在 0.1–100000 之间");
      expect(() => parseZhArgvStrict(["zh", "inject", "100001"])).toThrow("注资数额须在 0.1–100000 之间");

      // bid: 0.5 ~ 1e4
      expect(() => parseZhArgvStrict(["zh", "bid", "货栈", "--need", "0.2"])).toThrow(
        "竞拍数额须在 0.5–10000 之间",
      );
      expect(() => parseZhArgvStrict(["zh", "bid", "货栈", "--need", "10001"])).toThrow(
        "竞拍数额须在 0.5–10000 之间",
      );

      // sell: 股数 1 ~ 49, 价银 0.1 ~ 1e5
      expect(() => parseZhArgvStrict(["zh", "sell", "0", "--need", "10"])).toThrow("股数（%）须在 1–49 之间");
      expect(() => parseZhArgvStrict(["zh", "sell", "50", "--need", "10"])).toThrow("股数（%）须在 1–49 之间");
      expect(() => parseZhArgvStrict(["zh", "sell", "10", "--need", "0.05"])).toThrow(
        "卖股价银须在 0.1–100000 之间",
      );

      // lease: base 0 ~ 1e5, share 0 ~ 1.0, turns 1 ~ 360
      expect(() => parseZhArgvStrict(["zh", "lease", "Z01", "--share", "1.5"])).toThrow(
        "分成须在 0–1 之间",
      );
      expect(() => parseZhArgvStrict(["zh", "lease", "Z01", "--turns", "0"])).toThrow(
        "租期（旬数）须为正整数",
      );
      expect(() => parseZhArgvStrict(["zh", "lease", "Z01", "--turns", "400"])).toThrow(
        "租期（旬数）不能超过 360 旬",
      );
    });
  });

  // ─────────────────────────────────────────────────────────────
  // 3. buildExecutablePayload 纯函数提案构建与既有载荷测试
  // ─────────────────────────────────────────────────────────────

  describe("buildExecutablePayload edict_org 纯函数提案构建", () => {
    it("缺 org 标识返回 PAYLOAD_INCOMPLETE", () => {
      const res = buildExecutablePayload({}, { kind: "edict_org", op: "inject", params: { amount: 10 } });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.errorCode).toBe("PAYLOAD_INCOMPLETE");
        expect(res.missing).toContain("org");
      }
    });

    it("不支持的 org 返回 PAYLOAD_UNSUPPORTED", () => {
      const res = buildExecutablePayload(
        {},
        { kind: "edict_org", org: "unknown_org", op: "inject", params: { amount: 10 } },
      );
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.errorCode).toBe("PAYLOAD_UNSUPPORTED");
        expect(res.message).toContain('不支持的组织类型 "unknown_org"');
      }
    });

    it("不支持的 op 返回 PAYLOAD_UNSUPPORTED", () => {
      const res = buildExecutablePayload(
        {},
        { kind: "edict_org", org: "zonghui", op: "unknown_op", params: {} },
      );
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.errorCode).toBe("PAYLOAD_UNSUPPORTED");
        expect(res.message).toContain('不支持操作 "unknown_op"');
      }
    });

    it("缺必填参数返回 PAYLOAD_INCOMPLETE 并列出缺项", () => {
      const res = buildExecutablePayload(
        {},
        { kind: "edict_org", org: "zonghui", op: "bid", params: { name: "通州货栈" } }, // 缺 need
      );
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.errorCode).toBe("PAYLOAD_INCOMPLETE");
        expect(res.missing).toContain("need");
      }
    });

    it("合法提案成功构建：产出规范化 argv、人话描述展示逐项数额与仅供参考提示", () => {
      const res = buildExecutablePayload(
        {},
        {
          kind: "edict_org",
          org: "zonghui",
          op: "bid",
          params: {
            name: "顺天货栈",
            need: 8.5,
            prov: "北直隶",
            kind: "货栈",
            open: true,
          },
          note: "拟在顺天置产",
        },
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.kind).toBe("edict");
        expect(res.actionPayload.argv).toEqual([
          "zh",
          "bid",
          "顺天货栈",
          "--need",
          "8.5",
          "--prov",
          "北直隶",
          "--kind",
          "货栈",
          "--open",
          "--by",
          ZH_FIXED_BY,
        ]);
        expect(res.preview.text).toContain("总会竞拍置产：名称 顺天货栈，竞拍金额 8.5 万两");
        expect(res.preview.text).toContain("张榜");
        expect(res.preview.notes).toContain("仅供参考，执行时以当时的总会账为准");
      }
    });

    it("既有合法 argv 载荷直接被接受且经过严格规范化", () => {
      const res = buildExecutablePayload({
        argv: ["zh", "inject", "15"],
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.kind).toBe("edict");
        expect(res.actionPayload.argv).toEqual(["zh", "inject", "15", "--by", ZH_FIXED_BY]);
        expect(res.preview.text).toBe("总会注资：数额 15 万两");
      }
    });
  });
});
