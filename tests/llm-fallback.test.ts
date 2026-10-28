import { describe, expect, it } from "vitest";

import { KeyDecryptError } from "@/lib/crypto";
import { ModelUnavailableError } from "@/ai/openai-compatible";
import { planAttempts } from "@/ai/runTask";

/**
 * 主备模型的降级链。
 *
 * 真缺陷（上线基线核查时发现）：主 provider 的 key 解不开（换过 `APP_SECRET`）
 * 时，`resolveRoute` 直接抛 `KeyDecryptError`，整条任务当场失败——
 * **备用模型明明可用却永远轮不上**，「主失败了自动切备用」这条链等于没有。
 *
 * 正确行为：一条路解析失败只让那条失效，另一条照走；只有全都不行时才报错，
 * 且优先报「key 解不开」（能修的原因），而不是「还没配模型」（会把人引去重填）。
 */

type Resolved = { provider: { baseUrl: string; apiKey: string; name: string }; modelId: string; modelRowId: string };

const ok = (name: string): Resolved => ({
  provider: { baseUrl: `https://${name}.invalid`, apiKey: "sk-x", name },
  modelId: `m-${name}`,
  modelRowId: `id-${name}`,
});

describe("planAttempts", () => {
  it("主备都好：两条都试，先主后备", () => {
    const { attempts, error } = planAttempts({ primary: ok("主"), fallback: ok("备"), keyBroken: null });
    expect(error).toBeNull();
    expect(attempts.map((a) => a.resolved.provider.name)).toEqual(["主", "备"]);
    expect(attempts.map((a) => a.isFallback)).toEqual([false, true]);
  });

  it("主 key 解不开、备可用：**仍然轮到备用**（这正是原先断掉的那条）", () => {
    const { attempts, error } = planAttempts({
      primary: null,
      fallback: ok("备"),
      keyBroken: new KeyDecryptError(),
    });
    expect(error).toBeNull();
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.resolved.provider.name).toBe("备");
    expect(attempts[0]!.isFallback).toBe(true);
  });

  it("主可用、备 key 解不开：只试主，不因备用坏了而失败", () => {
    const { attempts, error } = planAttempts({
      primary: ok("主"),
      fallback: null,
      keyBroken: new KeyDecryptError(),
    });
    expect(error).toBeNull();
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.isFallback).toBe(false);
  });

  it("两边 key 都解不开：报 KeyDecryptError，不是「还没配模型」", () => {
    const broken = new KeyDecryptError();
    const { attempts, error } = planAttempts({ primary: null, fallback: null, keyBroken: broken });
    expect(attempts).toEqual([]);
    expect(error).toBe(broken);
    expect(error?.message).toContain("重填");
  });

  it("压根没配路由：报 ModelUnavailableError", () => {
    const { attempts, error } = planAttempts({ primary: null, fallback: null, keyBroken: null });
    expect(attempts).toEqual([]);
    expect(error).toBeInstanceOf(ModelUnavailableError);
  });
});
