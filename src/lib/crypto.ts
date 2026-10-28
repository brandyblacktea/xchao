import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";

/**
 * 玩家 API key 的静态加密（SPEC §5.12）。
 *
 * 三条硬要求：
 * - **AES-256-GCM**，密钥由 `APP_SECRET` 经 **scrypt + 固定 salt** 派生。
 *   固定 salt 是必须的：同一个 `APP_SECRET` 每次都得派生出同一把 key，
 *   否则重启一次旧密文就全解不开了。salt 不是秘密，它只用来把口令拉成 256 位。
 * - **格式带版本前缀**：`v1:iv:tag:密文`，各段 base64。留版本位是为了日后换算法。
 * - **解密失败抛专门的错误类型**，界面提示「去重填 API key」。
 *   最常见原因是 `APP_SECRET` 换过了；把底层的「认证数据校验失败」原样甩给用户，
 *   只会把人往错方向带。
 *
 * 另外：`maskKey` 只给前端看末四位；`encryptKey` 的明文不许进日志、不进导出。
 */

/** 派生密钥用的固定 salt。改动它等于让库里所有已存 key 作废，别动。 */
const KDF_SALT = "xchao-api-key-v1";

/** 密文格式版本；换算法时加 `v2:` 并保留 `v1` 的解密路径。 */
const VERSION = "v1";

const IV_BYTES = 12; // GCM 推荐 96 位
const KEY_BYTES = 32; // AES-256
const TAG_BYTES = 16;

/**
 * 解密失败。**专门类型**，调用方据此提示「去重填 API key」，
 * 而不是把原始错误抛给用户。
 */
export class KeyDecryptError extends Error {
  readonly code = "KEY_DECRYPT_FAILED";
  constructor(message = "API key 解密失败：多半是 APP_SECRET 换过了，请去重填 API key") {
    super(message);
    this.name = "KeyDecryptError";
  }
}

/** 配置缺失或格式非法（不是"换了密钥"，是"压根没配好"）。 */
export class KeyConfigError extends Error {
  readonly code = "KEY_CONFIG_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "KeyConfigError";
  }
}

/**
 * 由 `APP_SECRET` 派生 AES key。
 *
 * 用 `scryptSync` 而不是 `pbkdf2`：scrypt 的内存硬度更好，且 Node 内置。
 * 参数取 N=16384（默认），单次约几毫秒，够用。
 */
export function deriveKey(appSecret: string): Buffer {
  if (!appSecret || appSecret.length === 0) {
    throw new KeyConfigError("APP_SECRET 未设置，无法加密或解密 API key");
  }
  return scryptSync(appSecret, KDF_SALT, KEY_BYTES);
}

/** 加密：返回 `v1:iv:tag:密文`（各段 base64）。 */
export function encryptKey(plain: string, appSecret: string): string {
  if (typeof plain !== "string" || plain.length === 0) {
    throw new KeyConfigError("要加密的 key 为空");
  }
  const key = deriveKey(appSecret);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    VERSION,
    iv.toString("base64"),
    tag.toString("base64"),
    body.toString("base64"),
  ].join(":");
}

/**
 * 解密。失败一律抛 `KeyDecryptError`——不管是版本不对、格式坏了、还是 tag 校验没过，
 * 对用户来说都是同一件事：这个 key 解不开，去重填。
 */
export function decryptKey(stored: string, appSecret: string): string {
  if (typeof stored !== "string" || stored.length === 0) {
    throw new KeyDecryptError("库里没有可用的 API key 密文");
  }
  const parts = stored.split(":");
  if (parts.length !== 4) throw new KeyDecryptError("API key 密文格式不对");
  const [version, ivB64, tagB64, bodyB64] = parts as [string, string, string, string];
  if (version !== VERSION) {
    throw new KeyDecryptError(`API key 密文版本不认识：${version}（本版只认 ${VERSION}）`);
  }

  let key: Buffer;
  try {
    key = deriveKey(appSecret);
  } catch (err) {
    // APP_SECRET 没配是配置问题，不是密钥问题——单独抛，别混进「去重填」
    if (err instanceof KeyConfigError) throw err;
    throw new KeyDecryptError();
  }

  try {
    const iv = Buffer.from(ivB64, "base64");
    const tag = Buffer.from(tagB64, "base64");
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new Error("iv/tag 长度不对");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const out = Buffer.concat([decipher.update(Buffer.from(bodyB64, "base64")), decipher.final()]);
    return out.toString("utf8");
  } catch {
    // 换过 APP_SECRET 就会走到这里。故意不区分具体原因：
    // 对用户只有一个动作——去重填 API key。
    throw new KeyDecryptError();
  }
}

/**
 * 给前端显示用的掩码：只给末四位。
 *
 * 若 key 太短（<8 位），连四位都不给，以免"掩码"本身泄漏了大半。
 */
export function maskKey(plain: string): string {
  if (!plain) return "";
  const tail = plain.slice(-4);
  if (plain.length < 8) return "…";
  return `…${tail}`;
}

/** 库里存的是密文；要显示就得先解。解不开就返回 null（界面据此提示去重填）。 */
export function maskedFromStored(stored: string | null | undefined, appSecret: string): string | null {
  if (!stored) return null;
  try {
    return maskKey(decryptKey(stored, appSecret));
  } catch {
    return null;
  }
}
