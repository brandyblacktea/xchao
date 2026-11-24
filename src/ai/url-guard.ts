import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";

/**
 * LLM 服务商 `base_url` 安全校验与 SSRF 防护（审计第二批 B2-1）。
 *
 * 防护目标：
 * 1. 仅允许 `http:` / `https:`，拒绝 URL 携带 `username`/`password`/`?query`/`#hash`
 *    （防 `apiUrl()` 拼接路径时被 `?` 或 `#` 截断落入任意路径）；
 * 2. 静态拒绝本地/内网/云元数据主机名与全部非公网 IPv4 / IPv6 / IPv4 映射 IPv6 段；
 * 3. 请求前经 DNS 解析校验全部 A/AAAA 记录，若命中任一保留/内网 IP 直接拒绝（阻断 DNS 指向内网）。
 */

export class UnsafeBaseUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeBaseUrlError";
  }
}

export type HostLookupFn = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<Array<{ address: string; family: number }>>;

const BLOCKED_EXACT_HOSTS = new Set([
  "localhost",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "host.docker.internal",
  "gateway.docker.internal",
]);

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
];

function stripBrackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

/** 将点分十进制 IPv4 转为 32 位无符号整数；非法返回 null。 */
function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

/** 判断 IPv4 地址是否属于回环、私网、链路本地（含云元数据）、CGNAT、组播或保留段。 */
export function isBlockedIpv4(ip: string): boolean {
  const n = parseIpv4ToUint32(ip);
  if (n === null) return true;
  const a = (n >>> 24) & 0xff;
  const b = (n >>> 16) & 0xff;
  const c = (n >>> 8) & 0xff;

  if (a === 0) return true; // 0.0.0.0/8 未指定
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 回环
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 链路本地与云元数据
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF 协议保留
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 基准测试
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 组播与 240.0.0.0/4 保留/广播
  return false;
}

/** 将 IPv6（含 :: 缩写与尾部点分 IPv4）展开为 8 个 16 位段；非法返回 null。 */
function expandIpv6(raw: string): number[] | null {
  const withoutZone = raw.split("%")[0] ?? "";
  let input = withoutZone.toLowerCase();

  // 若末尾嵌入点分 IPv4（如 ::ffff:127.0.0.1），转换为两个 16 位十六进制段
  const lastColon = input.lastIndexOf(":");
  if (lastColon >= 0 && input.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4ToUint32(input.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    input = `${input.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = input.split("::");
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const segs = part.split(":");
    const nums: number[] = [];
    for (const seg of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
      nums.push(parseInt(seg, 16));
    }
    return nums;
  };

  const left = parsePart(halves[0] ?? "");
  const right = halves.length === 2 ? parsePart(halves[1] ?? "") : [];
  if (!left || !right) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/** 判断 IPv6 地址是否属于非公网/保留段（含 IPv4 映射与 NAT64 嵌入式 IPv4）。 */
export function isBlockedIpv6(ip: string): boolean {
  const groups = expandIpv6(stripBrackets(ip));
  if (!groups) return true;

  const allZeroPrefix = (count: number) => groups.slice(0, count).every((g) => g === 0);

  // ::/128 未指定 与 ::1/128 回环
  if (allZeroPrefix(7) && (groups[7] === 0 || groups[7] === 1)) return true;

  // ::ffff:0:0/96 IPv4 映射 IPv6（含 URL 规范化后的 ::ffff:7f00:1）
  if (allZeroPrefix(5) && groups[5] === 0xffff) {
    const v4 = `${(groups[6]! >>> 8) & 0xff}.${groups[6]! & 0xff}.${(groups[7]! >>> 8) & 0xff}.${groups[7]! & 0xff}`;
    return isBlockedIpv4(v4);
  }

  // ::ffff:0:0:0/96 IPv4 翻译地址
  if (allZeroPrefix(4) && groups[4] === 0xffff && groups[5] === 0) {
    const v4 = `${(groups[6]! >>> 8) & 0xff}.${groups[6]! & 0xff}.${(groups[7]! >>> 8) & 0xff}.${groups[7]! & 0xff}`;
    return isBlockedIpv4(v4);
  }

  // 64:ff9b::/96 NAT64 熟知前缀，校验尾 32 位 IPv4
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) {
    const v4 = `${(groups[6]! >>> 8) & 0xff}.${groups[6]! & 0xff}.${(groups[7]! >>> 8) & 0xff}.${groups[7]! & 0xff}`;
    return isBlockedIpv4(v4);
  }

  // 2002::/16 6to4（内嵌 IPv4 在 groups[1..2]）
  if (groups[0] === 0x2002) {
    const v4 = `${(groups[1]! >>> 8) & 0xff}.${groups[1]! & 0xff}.${(groups[2]! >>> 8) & 0xff}.${groups[2]! & 0xff}`;
    return isBlockedIpv4(v4);
  }

  const first = groups[0]!;
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 唯一本地地址 ULA
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
  if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 废弃站点本地
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 组播
  if (first === 0x2001 && groups[1] === 0x0db8) return true; // 2001:db8::/32 文档段
  if (first === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true; // 100::/64 丢弃前缀
  return false;
}

/** 统一判断字面量 IP（IPv4 或 IPv6）是否禁止访问。 */
export function isBlockedIp(rawIp: string): boolean {
  const bare = stripBrackets(rawIp.trim()).split("%")[0] ?? "";
  const family = net.isIP(bare);
  if (family === 4) return isBlockedIpv4(bare);
  if (family === 6) return isBlockedIpv6(bare);
  return true;
}

/**
 * 同步校验并解析服务商 `base_url`。
 *
 * 适用于表单保存、URL 拼接与请求前静态门禁。
 */
export function parseSafeProviderBaseUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new UnsafeBaseUrlError("base_url 不能为空");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new UnsafeBaseUrlError("base_url 不是合法的 http(s) 地址");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new UnsafeBaseUrlError("base_url 仅支持 http:// 或 https:// 协议");
  }
  if (parsed.username || parsed.password) {
    throw new UnsafeBaseUrlError("base_url 不得包含内嵌用户名或口令");
  }
  if (parsed.search || parsed.hash) {
    throw new UnsafeBaseUrlError("base_url 不得包含查询参数（?）或锚点（#）");
  }

  const bareHost = stripBrackets(parsed.hostname.toLowerCase()).replace(/\.+$/, "");
  if (!bareHost) {
    throw new UnsafeBaseUrlError("base_url 缺少合法主机名");
  }
  if (BLOCKED_EXACT_HOSTS.has(bareHost) || BLOCKED_HOST_SUFFIXES.some((s) => bareHost.endsWith(s))) {
    throw new UnsafeBaseUrlError("不允许访问本地、内网或元数据主机地址");
  }

  const ipFamily = net.isIP(bareHost);
  if (ipFamily !== 0 && isBlockedIp(bareHost)) {
    throw new UnsafeBaseUrlError("不允许访问回环、私网、链路本地或保留 IP 地址");
  }

  return parsed;
}

export interface ResolvedHostAddress {
  address: string;
  family: 4 | 6;
}

export interface ResolvedOutboundTarget {
  url: URL;
  /** 去掉 IPv6 方括号的原主机名（供 TLS SNI 与证书校验） */
  hostname: string;
  /** 全部已通过安全校验的出站地址（非空且逐条通过 !isBlockedIp） */
  addresses: readonly ResolvedHostAddress[];
}

/**
 * 发起外网请求前的完整 SSRF 校验与地址解析（Fail-Closed）。
 *
 * 严格约束：
 * 1. 先执行静态 URL 语法、协议、禁用主机名与字面量 IP 校验；
 * 2. 域名必须经 DNS 解析并至少返回一条地址，解析失败或返回空列表一律停止出站；
 * 3. 返回的全部 A/AAAA 记录必须逐条通过 `!isBlockedIp`，任一命中私网/回环/元数据段即拒绝；
 * 4. 返回已验证的固定地址列表供连接器绑定，避免后续连接再次触发未校验 DNS 解析（DNS rebinding）。
 */
export async function resolveSafeOutboundTarget(
  rawUrl: string,
  lookupFn: HostLookupFn = (host, opts) => dnsLookup(host, opts),
): Promise<ResolvedOutboundTarget> {
  const parsed = parseSafeProviderBaseUrl(rawUrl);
  const bareHost = stripBrackets(parsed.hostname.toLowerCase()).replace(/\.+$/, "");
  const literalFamily = net.isIP(bareHost);
  if (literalFamily === 4 || literalFamily === 6) {
    return {
      url: parsed,
      hostname: bareHost,
      addresses: Object.freeze([{ address: bareHost, family: literalFamily }]),
    };
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookupFn(bareHost, { all: true, verbatim: true });
  } catch {
    throw new UnsafeBaseUrlError("服务商域名解析失败，已停止出站请求");
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new UnsafeBaseUrlError("服务商域名未返回可用解析地址，已停止出站请求");
  }

  const verified: ResolvedHostAddress[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    const addr = typeof record?.address === "string" ? record.address.trim() : "";
    const family = net.isIP(addr);
    if ((family !== 4 && family !== 6) || isBlockedIp(addr)) {
      throw new UnsafeBaseUrlError("服务商地址解析到内网或保留 IP，已拒绝访问");
    }
    const dedupeKey = `${family}:${addr}`;
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      verified.push({ address: addr, family });
    }
  }

  if (verified.length === 0) {
    throw new UnsafeBaseUrlError("服务商域名未返回可用解析地址，已停止出站请求");
  }

  return {
    url: parsed,
    hostname: bareHost,
    addresses: Object.freeze(verified),
  };
}

/**
 * 兼容旧导出：校验并返回目标 URL（内部委托给 Fail-Closed 的 `resolveSafeOutboundTarget`）。
 */
export async function assertSafeOutboundUrl(
  rawUrl: string,
  lookupFn: HostLookupFn = (host, opts) => dnsLookup(host, opts),
): Promise<URL> {
  const resolved = await resolveSafeOutboundTarget(rawUrl, lookupFn);
  return resolved.url;
}

/**
 * 构造绑定到 `node:http` / `node:https` 的固定地址 `lookup` 函数。
 *
 * 绝不回退到系统 DNS：只返回本次校验通过的固定地址列表，并兼容 Node 20+
 * Happy Eyeballs（`options.all === true`）与单地址两种回调签名。
 */
export function createPinnedLookup(
  expectedHostname: string,
  verifiedAddresses: readonly ResolvedHostAddress[],
): net.LookupFunction {
  const normalizedExpected = stripBrackets(expectedHostname.toLowerCase()).replace(/\.+$/, "");
  if (
    !Array.isArray(verifiedAddresses) ||
    verifiedAddresses.length === 0 ||
    verifiedAddresses.some((entry) => (entry.family !== 4 && entry.family !== 6) || isBlockedIp(entry.address))
  ) {
    throw new UnsafeBaseUrlError("连接器缺少合法的已验证出站地址");
  }
  const snapshot = verifiedAddresses.map((entry) => ({
    address: entry.address,
    family: entry.family,
  }));

  return (hostname, options, callback) => {
    const cb = (typeof options === "function" ? options : callback) as (
      err: NodeJS.ErrnoException | null,
      address: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => void;
    const opts = typeof options === "object" && options !== null ? options : {};
    const requested = stripBrackets(String(hostname ?? "").toLowerCase()).replace(/\.+$/, "");
    if (requested !== normalizedExpected) {
      const err = new UnsafeBaseUrlError(`连接主机名不匹配：期望 ${normalizedExpected}，收到 ${requested}`) as NodeJS.ErrnoException;
      err.code = "ERR_SSRF_HOSTNAME_MISMATCH";
      process.nextTick(() => cb(err, "", 4));
      return;
    }

    const wantedFamily = opts.family === 4 || opts.family === 6 ? opts.family : 0;
    const matching = wantedFamily ? snapshot.filter((a) => a.family === wantedFamily) : snapshot;
    if (matching.length === 0) {
      const err = new Error(`已验证地址中不含 IPv${wantedFamily} 记录`) as NodeJS.ErrnoException;
      err.code = "ENOTFOUND";
      process.nextTick(() => cb(err, "", wantedFamily || 4));
      return;
    }

    if (opts.all) {
      process.nextTick(() => cb(null, matching.map((a) => ({ address: a.address, family: a.family }))));
      return;
    }
    process.nextTick(() => cb(null, matching[0]!.address, matching[0]!.family));
  };
}
