/**
 * 登录后跳转路径的白名单校验（纯函数）。
 *
 * 只接受站内相对路径，挡掉开放重定向（open redirect）：
 *   `//evil.com`、`/\evil.com`、`https://evil.com`、`%2F%2Fevil.com`、
 *   带控制字符（含换行，可用于响应头注入）的一律拒绝，回落 `fallback`。
 *
 * 为什么必须做：`?next=` 参数是攻击者可控的，一个放行不当就能把「刚输完口令的站主」
 * 送到钓鱼页上。
 */

const MAX_LENGTH = 2048;

function isSafe(path: string): boolean {
  if (path.length === 0 || path.length > MAX_LENGTH) return false;
  if (!path.startsWith("/")) return false;
  // `//host` 与 `/\host` 都会被浏览器当成协议相对 URL
  if (path.startsWith("//")) return false;
  if (path.includes("\\")) return false;
  // 控制字符（含 \r \n）会带来响应头注入与解析歧义
  if (/[\u0000-\u001f\u007f]/.test(path)) return false;
  // 带 scheme 的绝对地址
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path.slice(1))) return false;
  return true;
}

export function safeNextPath(next: string | null | undefined, fallback = "/"): string {
  if (typeof next !== "string") return fallback;

  // 控制字符必须在 trim 之前查：先 trim 会把 `/court\n` 洗成 `/court`，
  // 等于替攻击者把注入字符擦掉了（这一条曾被单测抓出来）。
  if (/[\u0000-\u001f\u007f]/.test(next)) return fallback;

  const raw = next.trim();
  if (!isSafe(raw)) return fallback;

  // 再按解码后的样子查一遍：`/%2F%2Fevil.com` 这类编码变体不能漏
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return fallback;
  }
  if (decoded !== raw && !isSafe(decoded)) return fallback;

  return raw;
}
