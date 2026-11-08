import { describe, expect, it } from "vitest";

import {
  ADVANCE_MODE_OPTIONS,
  ADVANCE_PRESET_OPTIONS,
  advanceModeLabel,
  calculateDaysElapsed,
  describeAdvanceModeError,
  formatAdvanceSpeed,
  formatCatchUpBannerText,
  formatCatchUpCappedNotice,
  formatCatchUpComplete,
  formatCatchUpProgress,
  newAdvanceModeKey,
  shouldShowCatchUpBanner,
  ADVANCE_MODE_VERSION_CONFLICT_MSG,
  ADVANCE_MODE_SLOTS_CADENCE_MSG,
  CATCH_UP_WARNING_SKIP,
  CATCH_UP_WARNING_UNDO,
} from "@/lib/advance/ui";

describe("推进方式纯函数与文案测试（T05 C⑯）", () => {
  describe("推进方式与节律格式化", () => {
    it("advanceModeLabel 返回正确的中文标签", () => {
      expect(advanceModeLabel("off")).toBe("关闭");
      expect(advanceModeLabel("lazy")).toBe("打开游戏时补算");
      expect(advanceModeLabel("background")).toBe("后台自动");
    });

    it("ADVANCE_MODE_OPTIONS 包含三档选项并含关键说明", () => {
      expect(ADVANCE_MODE_OPTIONS).toHaveLength(3);
      const bg = ADVANCE_MODE_OPTIONS.find((o) => o.mode === "background");
      expect(bg?.hint).toContain("尚未启用");
      expect(bg?.hint).toContain("选了也不会在后台推进");

      const lazy = ADVANCE_MODE_OPTIONS.find((o) => o.mode === "lazy");
      expect(lazy?.hint).toContain("不产生后台计算");
    });

    it("ADVANCE_PRESET_OPTIONS 包含三个预设选项", () => {
      const presets = ADVANCE_PRESET_OPTIONS.map((p) => p.preset);
      expect(presets).toEqual(["每天 1 旬", "每天 3 旬", "隔天 1 旬"]);
    });

    it("formatAdvanceSpeed 正确格式化推进速度", () => {
      expect(formatAdvanceSpeed({ cadence: "slots", xunPerTick: 1, everyDays: 1 })).toBe("按时段推进");
      expect(formatAdvanceSpeed({ cadence: "day", xunPerTick: 1, everyDays: 1 })).toBe("每天 1 旬");
      expect(formatAdvanceSpeed({ cadence: "day", xunPerTick: 3, everyDays: 1 })).toBe("每天 3 旬");
      expect(formatAdvanceSpeed({ cadence: "day", xunPerTick: 1, everyDays: 2 })).toBe("每 2 天 1 旬");
    });
  });

  describe("补算横幅展示判定与文案", () => {
    it("shouldShowCatchUpBanner 仅当 canCatchUp 为真且 pendingSlots > 0 时返回真", () => {
      expect(shouldShowCatchUpBanner(null, null)).toBe(false);
      expect(shouldShowCatchUpBanner({ canCatchUp: false }, { pendingSlots: 5 })).toBe(false);
      expect(shouldShowCatchUpBanner({ canCatchUp: true }, { pendingSlots: 0 })).toBe(false);
      expect(shouldShowCatchUpBanner({ canCatchUp: true }, { pendingSlots: 3 })).toBe(true);
    });

    it("calculateDaysElapsed 计算累计天数（含被略去天数）", () => {
      expect(calculateDaysElapsed({ pendingSlots: 3, abandonedSlots: 0 })).toBe(3);
      expect(calculateDaysElapsed({ pendingSlots: 90, abandonedSlots: 10 })).toBe(100);
    });

    it("formatCatchUpBannerText 正确格式化横幅主文案", () => {
      const text = formatCatchUpBannerText({
        pendingSlots: 5,
        pendingXun: 5,
        abandonedSlots: 0,
        fromDate: "2026-11-01",
        toDate: "2026-11-05",
      });
      expect(text).toBe("距上次已过 5 天，可补算 5 旬（从 2026-11-01 到 2026-11-05）");
    });

    it("横幅固定声明两大注意事项", () => {
      expect(CATCH_UP_WARNING_UNDO).toBe("补算之后不能再收回成命");
      expect(CATCH_UP_WARNING_SKIP).toBe("遇到未决的旨意时，补算可能比预计少推一旬");
    });

    it("formatCatchUpCappedNotice 仅在 capped 为真时返回截断提示并包含略去天数", () => {
      expect(
        formatCatchUpCappedNotice({ capped: false, pendingXun: 10, abandonedSlots: 0 }),
      ).toBeNull();

      const notice = formatCatchUpCappedNotice({
        capped: true,
        pendingXun: 90,
        abandonedSlots: 15,
      });
      expect(notice).toBe("超过 90 旬的部分已放弃，只补最近的 90 旬（已略去 15 天）");
    });

    it("formatCatchUpProgress 与 formatCatchUpComplete 格式化进度与完成文案", () => {
      expect(formatCatchUpProgress(10, 20)).toBe("已补算 10 旬，还剩 20 旬");
      expect(formatCatchUpComplete(30)).toBe("已补算 30 旬");
    });
  });

  describe("保存推进方式错误文案转换", () => {
    it("409 版本冲突转换为友好提示", () => {
      const msg = describeAdvanceModeError(409, "版本不匹配：库中 3，请求 2");
      expect(msg).toBe(ADVANCE_MODE_VERSION_CONFLICT_MSG);
      expect(msg).toBe("存档已变化，已刷新，请重试");
    });

    it("409 时段节律保护转换为明确选择预设的提示", () => {
      const msg = describeAdvanceModeError(409, "本存档是按时段推进，改成按天会覆盖原有节律，请在设置里明确选择一个预设后再切换");
      expect(msg).toBe(ADVANCE_MODE_SLOTS_CADENCE_MSG);
    });

    it("其他错误原样返回或返回默认提示", () => {
      expect(describeAdvanceModeError(400, "非法入参")).toBe("非法入参");
      expect(describeAdvanceModeError(500, "")).toBe("设置保存失败，请重试");
    });
  });

  describe("newAdvanceModeKey 幂等键生成测试（≤64 字符且高唯一性）", () => {
    it("连续生成 1000 个键全部 ≤ 64 字符且全部互不相同", () => {
      const COUNT = 1000;
      const keys = new Array(COUNT).fill(null).map(() => newAdvanceModeKey());

      expect(keys).toHaveLength(COUNT);
      for (const k of keys) {
        expect(typeof k).toBe("string");
        expect(k.length).toBeGreaterThan(0);
        expect(k.length).toBeLessThanOrEqual(64);
        expect(k).toMatch(/^am-/);
      }

      const uniqueKeys = new Set(keys);
      expect(uniqueKeys.size).toBe(COUNT);
    });

    it("在 crypto.randomUUID 不可用时退回时间戳+随机串，同样保证 ≤ 64 字符且非空", () => {
      const originalUUID = globalThis.crypto?.randomUUID;
      try {
        if (globalThis.crypto) {
          // @ts-expect-error 测试环境覆盖不可用场景
          delete globalThis.crypto.randomUUID;
        }
        const fallbackKeys = Array.from({ length: 50 }, () => newAdvanceModeKey());
        for (const k of fallbackKeys) {
          expect(typeof k).toBe("string");
          expect(k.length).toBeGreaterThan(0);
          expect(k.length).toBeLessThanOrEqual(64);
          expect(k).toMatch(/^am-/);
        }
        expect(new Set(fallbackKeys).size).toBe(50);
      } finally {
        if (globalThis.crypto && originalUUID) {
          globalThis.crypto.randomUUID = originalUUID;
        }
      }
    });
  });
});

