import { describe, expect, it } from "vitest";

import {
  KeyConfigError,
  KeyDecryptError,
  decryptKey,
  deriveKey,
  encryptKey,
  maskKey,
  maskedFromStored,
} from "@/lib/crypto";

/**
 * 玩家 API key 的加密（SPEC §5.12）。
 *
 * 重点验三件事：
 * 1. 同一 `APP_SECRET` 能往复（固定 salt 的意义）。
 * 2. 换 `APP_SECRET` 会解不开，且抛的是**专门类型**，界面才能提示「去重填 API key」。
 * 3. 密文格式带版本前缀，且每次加密的 IV 不同（同一明文两次密文不同）。
 */

const SECRET = "test-app-secret-do-not-use";
const OTHER = "another-secret";

describe("deriveKey：固定 salt 派生", () => {
  it("同一个 APP_SECRET 每次派生出同一把 key", () => {
    const a = deriveKey(SECRET);
    const b = deriveKey(SECRET);
    expect(a.equals(b)).toBe(true);
    expect(a.length).toBe(32); // AES-256
  });

  it("不同 APP_SECRET 派生出不同 key", () => {
    expect(deriveKey(SECRET).equals(deriveKey(OTHER))).toBe(false);
  });

  it("APP_SECRET 为空时抛配置错误，而不是给出一个空 key", () => {
    expect(() => deriveKey("")).toThrow(KeyConfigError);
  });
});

describe("encryptKey / decryptKey", () => {
  it("能原样解回来（含中文、冒号、空格这些刁钻字符）", () => {
    for (const plain of ["sk-abc123", "sk-中文-key", "a:b:c:d", "  leading and trailing  "]) {
      expect(decryptKey(encryptKey(plain, SECRET), SECRET)).toBe(plain);
    }
  });

  it("密文是 v1:iv:tag:密文 四段，且每段是 base64", () => {
    const stored = encryptKey("sk-abc123", SECRET);
    const parts = stored.split(":");
    expect(parts).toHaveLength(4);
    expect(parts[0]).toBe("v1");
    for (const seg of parts.slice(1)) {
      expect(seg).toMatch(/^[A-Za-z0-9+/]*={0,2}$/);
    }
  });

  it("同一明文两次加密的密文不同（IV 随机）", () => {
    const a = encryptKey("sk-abc123", SECRET);
    const b = encryptKey("sk-abc123", SECRET);
    expect(a).not.toBe(b);
    // 但都能解回同一个明文
    expect(decryptKey(a, SECRET)).toBe("sk-abc123");
    expect(decryptKey(b, SECRET)).toBe("sk-abc123");
  });

  it("密文里看不到明文", () => {
    const plain = "sk-verysecretvalue";
    expect(encryptKey(plain, SECRET)).not.toContain(plain);
  });

  it("空 key 拒绝加密", () => {
    expect(() => encryptKey("", SECRET)).toThrow(KeyConfigError);
  });
});

describe("解密失败的三种情形都抛 KeyDecryptError", () => {
  it("换了 APP_SECRET（最常见）", () => {
    const stored = encryptKey("sk-abc123", SECRET);
    expect(() => decryptKey(stored, OTHER)).toThrow(KeyDecryptError);
  });

  it("密文被篡改", () => {
    const stored = encryptKey("sk-abc123", SECRET);
    const parts = stored.split(":");
    // 改密文最后一个字符
    const body = parts[3]!;
    const flipped = body.slice(0, -2) + (body.endsWith("A=") ? "B=" : "A=");
    expect(() => decryptKey([parts[0], parts[1], parts[2], flipped].join(":"), SECRET)).toThrow(
      KeyDecryptError,
    );
  });

  it("格式不对（段数、版本）", () => {
    expect(() => decryptKey("not-a-ciphertext", SECRET)).toThrow(KeyDecryptError);
    expect(() => decryptKey("v9:aa:bb:cc", SECRET)).toThrow(KeyDecryptError);
    expect(() => decryptKey("", SECRET)).toThrow(KeyDecryptError);
  });

  it("错误信息指向「去重填 API key」，不带底层术语", () => {
    const stored = encryptKey("sk-abc123", SECRET);
    try {
      decryptKey(stored, OTHER);
      expect.unreachable("应当抛错");
    } catch (err) {
      expect(err).toBeInstanceOf(KeyDecryptError);
      const msg = (err as Error).message;
      expect(msg).toContain("重填");
      // 不许把底层原因原样甩给用户
      expect(msg).not.toContain("unable to authenticate");
      expect(msg).not.toContain("bad decrypt");
    }
  });

  it("APP_SECRET 未设时抛的是配置错误，不是「去重填」", () => {
    const stored = encryptKey("sk-abc123", SECRET);
    expect(() => decryptKey(stored, "")).toThrow(KeyConfigError);
  });
});

describe("maskKey：前端只拿末四位", () => {
  it("正常 key 给末四位", () => {
    expect(maskKey("sk-abcdefgh1234")).toBe("…1234");
  });

  it("太短的 key 连四位都不给", () => {
    expect(maskKey("abc")).toBe("…");
    expect(maskKey("abcdefg")).toBe("…");
  });

  it("空值给空串", () => {
    expect(maskKey("")).toBe("");
  });

  it("掩码里不含 key 的中段", () => {
    const plain = "sk-verysecretvalue9z";
    const masked = maskKey(plain);
    expect(masked).not.toContain("secret");
  });
});

describe("maskedFromStored：库里只有密文，显示要现解", () => {
  it("能解时给掩码", () => {
    const stored = encryptKey("sk-abcdefgh1234", SECRET);
    expect(maskedFromStored(stored, SECRET)).toBe("…1234");
  });

  it("换过 APP_SECRET 给 null（界面据此提示去重填）", () => {
    const stored = encryptKey("sk-abcdefgh1234", SECRET);
    expect(maskedFromStored(stored, OTHER)).toBeNull();
  });

  it("库里没有 key 给 null", () => {
    expect(maskedFromStored(null, SECRET)).toBeNull();
    expect(maskedFromStored(undefined, SECRET)).toBeNull();
    expect(maskedFromStored("", SECRET)).toBeNull();
  });
});
