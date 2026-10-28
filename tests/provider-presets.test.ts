import { describe, expect, it } from "vitest";

import { apiUrl } from "@/ai/openai-compatible";
import { PRESETS, presetByKey, presetLabel, switchPreset, listSummary, type ProviderFormState } from "@/ai/presets";

/**
 * 端点拼接与供应商预设（SPEC §5.7、需求对照 R01／R02）。
 *
 * 这组测试的出发点是**一个真 bug**：原来的 `apiUrl` 是
 * 「不以 `/vN` 结尾就补 `/v1`」，而 Google 的 OpenAI 兼容根地址是
 * `https://generativelanguage.googleapis.com/v1beta/openai/`——结尾是 `openai`，
 * 于是被补成 `…/v1beta/openai/v1/chat/completions`，多一层版本段。
 *
 * 注意：**我没能用无效 key 实测出「错误地址会 404」**——Google 对不存在的路径
 * 也先回 `400 INVALID_ARGUMENT「Please pass a valid API key」`（先校验凭据再匹配路由），
 * 两个地址响应一模一样。所以这里的判据是「必须等于官方文档给的根地址拼接结果」，
 * 而不是「实测 404」。真正确认要等有 key 时跑设置页的「测连通」。
 */

describe("apiUrl：不能给已经是完整前缀的地址再补 /v1", () => {
  it("Google：路径已含 /v1beta/openai，不再补", () => {
    const u = apiUrl("https://generativelanguage.googleapis.com/v1beta/openai/", "/chat/completions");
    expect(u).toBe("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    expect(u).not.toContain("/openai/v1/");
  });

  it("Google：末尾没斜杠也一样", () => {
    expect(apiUrl("https://generativelanguage.googleapis.com/v1beta/openai", "/models")).toBe(
      "https://generativelanguage.googleapis.com/v1beta/openai/models",
    );
  });

  it("xAI：官方给的 base 自带 /v1，不重复补", () => {
    const u = apiUrl("https://api.x.ai/v1", "/chat/completions");
    expect(u).toBe("https://api.x.ai/v1/chat/completions");
    expect(u).not.toContain("/v1/v1");
  });

  it("OpenRouter：/api/v1 结尾，不补", () => {
    expect(apiUrl("https://openrouter.ai/api/v1", "/models")).toBe("https://openrouter.ai/api/v1/models");
  });

  it("智谱：/api/paas/v4 结尾，不补", () => {
    expect(apiUrl("https://open.bigmodel.cn/api/paas/v4", "/chat/completions")).toBe(
      "https://open.bigmodel.cn/api/paas/v4/chat/completions",
    );
  });

  it("裸域名：OpenAI／DeepSeek／硅基流动 要补 /v1（原有行为不能破）", () => {
    expect(apiUrl("https://api.openai.com", "/chat/completions")).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
    expect(apiUrl("https://api.deepseek.com", "/models")).toBe("https://api.deepseek.com/v1/models");
    expect(apiUrl("https://api.siliconflow.cn/", "/models")).toBe("https://api.siliconflow.cn/v1/models");
  });

  it("path 是否带前导斜杠都能拼对", () => {
    expect(apiUrl("https://api.openai.com", "chat/completions")).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
  });

  it("多余尾斜杠被收敛", () => {
    expect(apiUrl("https://api.openai.com///", "/models")).toBe("https://api.openai.com/v1/models");
  });
});

describe("预设表", () => {
  it("覆盖需求点名的 Google 与 xAI，且都是 openai-compatible", () => {
    const g = presetByKey("google");
    const x = presetByKey("xai");
    expect(g?.label).toContain("Gemini");
    expect(x?.label).toContain("Grok");
    expect(g?.kind).toBe("openai-compatible");
    expect(x?.kind).toBe("openai-compatible");
  });

  it("每个非自定义预设的 baseUrl，经 apiUrl 拼出来都不含重复版本段", () => {
    for (const p of PRESETS) {
      if (p.custom) continue;
      const u = apiUrl(p.baseUrl, "/chat/completions");
      expect(u, `${p.label} 拼出 ${u}`).not.toMatch(/\/v\d+\/v\d+\//);
      expect(u).not.toContain("/openai/v1/");
    }
  });

  it("Google 的默认地址与官方文档一致", () => {
    expect(presetByKey("google")?.baseUrl).toBe(
      "https://generativelanguage.googleapis.com/v1beta/openai",
    );
  });

  it("xAI 的默认地址与官方文档一致", () => {
    expect(presetByKey("xai")?.baseUrl).toBe("https://api.x.ai/v1");
  });

  it("自定义项没有默认地址", () => {
    const c = presetByKey("custom");
    expect(c?.custom).toBe(true);
    expect(c?.baseUrl).toBe("");
  });

  it("未知 key 回退为自定义，不抛错", () => {
    expect(presetByKey("nope")).toBeUndefined();
    expect(presetLabel("nope")).toBe("自定义（OpenAI 兼容）");
    expect(presetLabel(null)).toBe("自定义（OpenAI 兼容）");
  });
});

describe("切换供应商：必须清掉上一家的 key 与探测结果", () => {
  const base: ProviderFormState = {
    preset: "deepseek",
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    apiKey: "sk-deepseek-secret",
    probed: ["deepseek-chat", "deepseek-reasoner"],
    probedFor: "p-deepseek",
    pickedModel: "deepseek-chat",
  };

  it("切到 Google 后 key 与探测结果都被清空", () => {
    const next = switchPreset(base, "google");
    expect(next.apiKey).toBe("");
    expect(next.probed).toBeNull();
    expect(next.probedFor).toBeNull();
    expect(next.pickedModel).toBe("");
  });

  it("切到 Google 后地址换成 Google 的默认值", () => {
    const next = switchPreset(base, "google");
    expect(next.baseUrl).toBe("https://generativelanguage.googleapis.com/v1beta/openai");
  });

  it("名字自动跟随品牌（玩家没改过名字时）", () => {
    expect(switchPreset(base, "xai").name).toBe("xAI（Grok）");
  });

  it("玩家改过的名字不被预设覆盖", () => {
    const custom = { ...base, name: "我的主力模型" };
    expect(switchPreset(custom, "xai").name).toBe("我的主力模型");
  });

  it("切到自定义时地址清空，等玩家填", () => {
    const next = switchPreset(base, "custom");
    expect(next.baseUrl).toBe("");
    expect(next.apiKey).toBe("");
  });

  it("切换不改动与凭据无关的东西（比如表单其它状态）", () => {
    const next = switchPreset(base, "google");
    expect(next.preset).toBe("google");
    expect(Object.keys(next).sort()).toEqual(Object.keys(base).sort());
  });
});

describe("列表摘要", () => {
  it("有选中时带上选中项", () => {
    expect(listSummary(12, "gemini-2.0-flash")).toBe("共 12 个，当前选中 gemini-2.0-flash");
  });

  it("没选中只有总数", () => {
    expect(listSummary(3, "")).toBe("共 3 个");
  });

  it("空列表", () => {
    expect(listSummary(0, "")).toBe("暂无模型");
  });
});
