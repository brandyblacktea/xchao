import { describe, expect, it } from "vitest";
import { parseAutoArgvStrict, AUTO_FIXED_BY } from "@/engine-client/argv-whitelist";
import { PlayerFacingError } from "@/lib/api-error";

describe("T05-b3 auto 命令白名单封闭集合与严格解析", () => {
  describe("允许的白名单命令（表驱动测试）", () => {
    const ALLOWED_CASES = [
      {
        name: "auto show",
        argv: ["auto", "show"],
        expectedCanonical: ["auto", "show"],
        expectedOp: "show",
      },
      {
        name: "auto on",
        argv: ["auto", "on"],
        expectedCanonical: ["auto", "on", "--by", AUTO_FIXED_BY],
        expectedOp: "on",
      },
      {
        name: "auto off",
        argv: ["auto", "off"],
        expectedCanonical: ["auto", "off", "--by", AUTO_FIXED_BY],
        expectedOp: "off",
      },
      {
        name: "auto preset daily",
        argv: ["auto", "preset", "daily"],
        expectedCanonical: ["auto", "preset", "daily", "--by", AUTO_FIXED_BY],
        expectedOp: "preset",
        expectedPreset: "daily",
      },
      {
        name: "auto set xun_per_tick 1",
        argv: ["auto", "set", "xun_per_tick", "1"],
        expectedCanonical: ["auto", "set", "xun_per_tick", "1", "--by", AUTO_FIXED_BY],
        expectedOp: "set",
        expectedKey: "xun_per_tick",
        expectedValue: 1,
      },
      {
        name: "auto set xun_per_tick 3",
        argv: ["auto", "set", "xun_per_tick", "3"],
        expectedCanonical: ["auto", "set", "xun_per_tick", "3", "--by", AUTO_FIXED_BY],
        expectedOp: "set",
        expectedKey: "xun_per_tick",
        expectedValue: 3,
      },
      {
        name: "auto set every_days 1",
        argv: ["auto", "set", "every_days", "1"],
        expectedCanonical: ["auto", "set", "every_days", "1", "--by", AUTO_FIXED_BY],
        expectedOp: "set",
        expectedKey: "every_days",
        expectedValue: 1,
      },
      {
        name: "auto set every_days 2",
        argv: ["auto", "set", "every_days", "2"],
        expectedCanonical: ["auto", "set", "every_days", "2", "--by", AUTO_FIXED_BY],
        expectedOp: "set",
        expectedKey: "every_days",
        expectedValue: 2,
      },
    ];

    for (const tc of ALLOWED_CASES) {
      it(`允许: ${tc.name}`, () => {
        const parsed = parseAutoArgvStrict(tc.argv);
        expect(parsed.canonicalArgv).toEqual(tc.expectedCanonical);
        expect(parsed.op).toBe(tc.expectedOp);
        if (tc.expectedPreset) expect(parsed.preset).toBe(tc.expectedPreset);
        if (tc.expectedKey) expect(parsed.key).toBe(tc.expectedKey);
        if (tc.expectedValue) expect(parsed.value).toBe(tc.expectedValue);
      });
    }
  });

  describe("拒绝的非法命令与参数（表驱动测试）", () => {
    const REJECTED_CASES = [
      // 1. 预设限制：拒绝 tri 或其他预设
      { name: "拒绝 preset tri", argv: ["auto", "preset", "tri"], errMatch: "tri" },
      { name: "拒绝 preset weekly", argv: ["auto", "preset", "weekly"], errMatch: "仅允许 daily" },

      // 2. 拒绝 route 子命令
      { name: "拒绝 auto route", argv: ["auto", "route", "set", "case"], errMatch: "auto route" },
      { name: "拒绝 auto route show", argv: ["auto", "route", "show"], errMatch: "auto route" },

      // 3. 拒绝 set 其他键
      { name: "拒绝 set cadence", argv: ["auto", "set", "cadence", "slots"], errMatch: "仅允许 xun_per_tick, every_days" },
      { name: "拒绝 set wake_per_xun", argv: ["auto", "set", "wake_per_xun", "2"], errMatch: "仅允许 xun_per_tick, every_days" },
      { name: "拒绝 set wake_per_day", argv: ["auto", "set", "wake_per_day", "3"], errMatch: "仅允许 xun_per_tick, every_days" },
      { name: "拒绝 set time", argv: ["auto", "set", "time", "12:00"], errMatch: "仅允许 xun_per_tick, every_days" },
      { name: "拒绝 set lock_wait", argv: ["auto", "set", "lock_wait", "30"], errMatch: "仅允许 xun_per_tick, every_days" },

      // 4. 拒绝 xun_per_tick 其他值（只能是 1 或 3）
      { name: "拒绝 xun_per_tick=0", argv: ["auto", "set", "xun_per_tick", "0"], errMatch: "只能是 1 或 3" },
      { name: "拒绝 xun_per_tick=2", argv: ["auto", "set", "xun_per_tick", "2"], errMatch: "只能是 1 或 3" },
      { name: "拒绝 xun_per_tick=5", argv: ["auto", "set", "xun_per_tick", "5"], errMatch: "只能是 1 或 3" },
      { name: "拒绝 xun_per_tick=-1", argv: ["auto", "set", "xun_per_tick", "-1"], errMatch: "非法旗标" }, // 负数解析为旗标拦截

      // 5. 拒绝 every_days 其他值（只能是 1 或 2）
      { name: "拒绝 every_days=0", argv: ["auto", "set", "every_days", "0"], errMatch: "只能是 1 或 2" },
      { name: "拒绝 every_days=3", argv: ["auto", "set", "every_days", "3"], errMatch: "只能是 1 或 2" },
      { name: "拒绝 every_days=7", argv: ["auto", "set", "every_days", "7"], errMatch: "只能是 1 或 2" },

      // 6. 拒绝客户端自传 --by
      { name: "拒绝客户端传入 --by", argv: ["auto", "on", "--by", "玩家自定义"], errMatch: "--by 由服务端指定" },
      { name: "拒绝客户端传入 --by=xxx", argv: ["auto", "off", "--by=自定义"], errMatch: "--by 由服务端指定" },
      { name: "拒绝客户端在 set 传入 --by", argv: ["auto", "set", "xun_per_tick", "1", "--by", "abc"], errMatch: "--by 由服务端指定" },

      // 7. 拒绝未知旗标与重复旗标
      { name: "拒绝未知旗标 --force", argv: ["auto", "on", "--force"], errMatch: "未知或非法旗标" },
      { name: "拒绝未知旗标 -f", argv: ["auto", "show", "-f"], errMatch: "未知或非法旗标" },
      { name: "拒绝未知旗标 --lead", argv: ["auto", "preset", "daily", "--lead", "内阁"], errMatch: "未知或非法旗标" },

      // 8. 拒绝多余位置参数
      { name: "拒绝 auto show 多余参数", argv: ["auto", "show", "extra"], errMatch: "不接受额外参数" },
      { name: "拒绝 auto on 多余参数", argv: ["auto", "on", "extra"], errMatch: "不接受额外参数" },
      { name: "拒绝 auto off 多余参数", argv: ["auto", "off", "extra"], errMatch: "不接受额外参数" },
      { name: "拒绝 auto preset 多余参数", argv: ["auto", "preset", "daily", "extra"], errMatch: "必须且仅接受一个预设名" },
      { name: "拒绝 auto set 缺少参数", argv: ["auto", "set", "xun_per_tick"], errMatch: "必须且仅接受一个键与一个值" },
      { name: "拒绝 auto set 多余参数", argv: ["auto", "set", "xun_per_tick", "1", "extra"], errMatch: "必须且仅接受一个键与一个值" },

      // 9. 缺少或未知子命令
      { name: "拒绝空 argv", argv: [], errMatch: "缺少可执行的 auto 子命令" },
      { name: "拒绝仅 auto", argv: ["auto"], errMatch: "缺少可执行的 auto 子命令" },
      { name: "拒绝非 auto 子命令", argv: ["act", "拨款"], errMatch: "只接受 auto 开头" },
      { name: "拒绝未知 op", argv: ["auto", "destroy"], errMatch: "不允许的 auto 操作" },
    ];

    for (const tc of REJECTED_CASES) {
      it(`拒绝: ${tc.name}`, () => {
        expect(() => parseAutoArgvStrict(tc.argv)).toThrowError(
          expect.objectContaining({
            name: "PlayerFacingError",
            message: expect.stringContaining(tc.errMatch),
          }),
        );
      });
    }
  });

  describe("变异验证（放宽任一限制必须有测试变红）", () => {
    it("变异防护 1: 放宽 preset tri 时必挂", () => {
      expect(() => parseAutoArgvStrict(["auto", "preset", "tri"])).toThrow();
    });

    it("变异防护 2: 放宽 xun_per_tick 允许 2 时必挂", () => {
      expect(() => parseAutoArgvStrict(["auto", "set", "xun_per_tick", "2"])).toThrow();
    });

    it("变异防护 3: 放宽 every_days 允许 3 时必挂", () => {
      expect(() => parseAutoArgvStrict(["auto", "set", "every_days", "3"])).toThrow();
    });

    it("变异防护 4: 放宽 set cadence 时必挂", () => {
      expect(() => parseAutoArgvStrict(["auto", "set", "cadence", "day"])).toThrow();
    });

    it("变异防护 5: 放行客户端 --by 时必挂", () => {
      expect(() => parseAutoArgvStrict(["auto", "on", "--by", "皇帝诏曰"])).toThrow();
    });
  });
});
