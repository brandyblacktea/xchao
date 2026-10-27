/**
 * X朝 网页版 · Python 兼容层参考实现（packages/engine/src/py/）
 * 目的：让 TS 引擎与 Python 3 版 sim.py 的随机数、舍入、格式化、JSON 输出逐字节一致。
 * 已对拍（Python 3.13）：
 *   - PyRandom：6 个字符串种子 × 3000 次混合调用（randint/choice/sample/random）0 差异
 *   - pyRound0 / pyRoundN / r1 / fmtFixed / fmtG：20000 个随机与边界值 0 差异
 *   - pyFloatRepr：20000+ 值与 repr(float) 0 差异
 * 运行环境：Node.js（需要 node:crypto 的 sha512；Edge 运行时请换纯 JS sha512）。
 */
import { createHash } from "node:crypto";

/* ------------------------------------------------------------------ */
/* 1. random.Random（MT19937，str 种子 version=2）                      */
/* ------------------------------------------------------------------ */
export class PyRandom {
  private mt = new Uint32Array(624);
  private mti = 625;
  constructor(seed: string | number) { this.seed(seed); }

  private initGenrand(s: number) {
    const mt = this.mt; mt[0] = s >>> 0;
    for (let i = 1; i < 624; i++) {
      const prev = mt[i - 1] ^ (mt[i - 1] >>> 30);
      mt[i] = (Math.imul(1812433253, prev) + i) >>> 0;
    }
    this.mti = 624;
  }
  private initByArray(key: number[]) {
    this.initGenrand(19650218);
    const mt = this.mt, N = 624; let i = 1, j = 0;
    for (let k = Math.max(N, key.length); k; k--) {
      const prev = mt[i - 1] ^ (mt[i - 1] >>> 30);
      mt[i] = ((mt[i] ^ Math.imul(prev, 1664525)) + key[j] + j) >>> 0; i++; j++;
      if (i >= N) { mt[0] = mt[N - 1]; i = 1; }
      if (j >= key.length) j = 0;
    }
    for (let k = N - 1; k; k--) {
      const prev = mt[i - 1] ^ (mt[i - 1] >>> 30);
      mt[i] = ((mt[i] ^ Math.imul(prev, 1566083941)) - i) >>> 0; i++;
      if (i >= N) { mt[0] = mt[N - 1]; i = 1; }
    }
    mt[0] = 0x80000000;
  }
  /** Python: str → int.from_bytes(a + sha512(a).digest(), "big")；按 32 位从低到高拆成 key */
  seed(a: string | number) {
    let big: bigint;
    if (typeof a === "string") {
      const b = Buffer.from(a, "utf8");
      const all = Buffer.concat([b, createHash("sha512").update(b).digest()]);
      big = BigInt("0x" + (all.toString("hex") || "0"));
    } else big = BigInt(Math.abs(a));
    const key: number[] = [];
    if (big === 0n) key.push(0);
    while (big > 0n) { key.push(Number(big & 0xffffffffn)); big >>= 32n; }
    this.initByArray(key);
  }
  private genrand(): number {
    const mt = this.mt; let y: number;
    if (this.mti >= 624) {
      for (let kk = 0; kk < 624; kk++) {
        y = (mt[kk] & 0x80000000) | (mt[(kk + 1) % 624] & 0x7fffffff);
        mt[kk] = mt[(kk + 397) % 624] ^ (y >>> 1) ^ ((y & 1) ? 0x9908b0df : 0);
      }
      this.mti = 0;
    }
    y = mt[this.mti++];
    y ^= (y >>> 11); y ^= (y << 7) & 0x9d2c5680; y ^= (y << 15) & 0xefc60000; y ^= (y >>> 18);
    return y >>> 0;
  }
  getrandbits(k: number): number {
    if (k > 32) throw new Error("getrandbits(k>32) 未实现（X朝用不到）");
    return this.genrand() >>> (32 - k);
  }
  /** CPython _randbelow_with_getrandbits */
  randbelow(n: number): number {
    if (n <= 0) return 0;
    const k = n.toString(2).length; let r = this.getrandbits(k);
    while (r >= n) r = this.getrandbits(k);
    return r;
  }
  randint(a: number, b: number): number { return a + this.randbelow(b - a + 1); }
  choice<T>(seq: readonly T[]): T { return seq[this.randbelow(seq.length)]; }
  /** 53 位浮点 [0,1) */
  random(): number {
    const a = this.genrand() >>> 5, b = this.genrand() >>> 6;
    return (a * 67108864 + b) / 9007199254740992;
  }
  /** 只实现「池法」分支（n ≤ setsize）；X朝只对 5 派系取 2，够用 */
  sample<T>(pop: readonly T[], k: number): T[] {
    const n = pop.length; let setsize = 21;
    if (k > 5) setsize += 4 ** Math.ceil(Math.log(k * 3) / Math.log(4));
    if (n > setsize) throw new Error("sample 集合法分支未实现");
    const pool = [...pop], res: T[] = [];
    for (let i = 0; i < k; i++) { const j = this.randbelow(n - i); res.push(pool[j]); pool[j] = pool[n - i - 1]; }
    return res;
  }
}

/** sim.py:Dice 的等价物 */
export class Dice {
  r: PyRandom; log: string[] = [];
  constructor(seed: string) { this.r = new PyRandom(seed); }
  d(n: number, why: string): number { const v = this.r.randint(1, n); this.log.push(`${why}:d${n}=${v}`); return v; }
  pick<T>(seq: Iterable<T>): T { return this.r.choice([...seq]); }
}

/* ------------------------------------------------------------------ */
/* 2. 精确十进制展开 → 舍入与格式化                                      */
/* ------------------------------------------------------------------ */
function exactDec(x: number): { neg: boolean; digits: string; scale: number } {
  const dv = new DataView(new ArrayBuffer(8)); dv.setFloat64(0, x);
  const hi = dv.getUint32(0), lo = dv.getUint32(4);
  const neg = (hi >>> 31) === 1, bexp = (hi >>> 20) & 0x7ff;
  let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo); let e: number;
  if (bexp === 0) e = -1074; else { mant |= 1n << 52n; e = bexp - 1075; }
  if (mant === 0n) return { neg, digits: "0", scale: 0 };
  if (e >= 0) return { neg, digits: (mant << BigInt(e)).toString(), scale: 0 };
  return { neg, digits: (mant * 5n ** BigInt(-e)).toString(), scale: -e };
}

/** Python "%.{p}f"（精确值上半偶舍入） */
export function fmtFixed(x: number, p: number): string {
  if (!isFinite(x)) return isNaN(x) ? "nan" : (x > 0 ? "inf" : "-inf");
  const { neg, digits, scale } = exactDec(x); const D = BigInt(digits);
  let q: bigint;
  if (scale <= p) q = D * 10n ** BigInt(p - scale);
  else {
    const div = 10n ** BigInt(scale - p); q = D / div; const r = D % div, half = div / 2n;
    if (r > half || (r === half && q % 2n === 1n)) q += 1n;
  }
  let s = q.toString();
  if (p > 0) { s = s.padStart(p + 1, "0"); s = s.slice(0, -p) + "." + s.slice(-p); }
  return (neg ? "-" : "") + s;
}
/** Python round(x, n)（n≥0） */
export const pyRoundN = (x: number, n: number): number => Number(fmtFixed(x, n));
/** Python round(x) → int */
export const pyRound0 = (x: number): number => Number(fmtFixed(x, 0)) + 0; // +0 去掉 -0
/** sim.py:r1 = round(x + 0.0, 1) */
export const r1 = (x: number): number => pyRoundN(x + 0.0, 1);

/** Python "%g"（默认 6 位有效数字） */
export function fmtG(x: number, P = 6): string {
  if (x === 0) return Object.is(x, -0) ? "-0" : "0";
  if (!isFinite(x)) return isNaN(x) ? "nan" : (x > 0 ? "inf" : "-inf");
  const { neg, digits, scale } = exactDec(x); const D = BigInt(digits);
  let exp = digits.length - 1 - scale;
  const drop = digits.length - P; let q = D;
  if (drop > 0) {
    const div = 10n ** BigInt(drop); q = D / div; const r = D % div, half = div / 2n;
    if (r > half || (r === half && q % 2n === 1n)) q += 1n;
    if (q.toString().length > P) exp += 1;
  }
  const sig = q.toString().slice(0, P).padEnd(P, "0");
  if (exp < -4 || exp >= P) {
    let m = sig[0] + "." + sig.slice(1); m = m.replace(/\.?0+$/, "");
    return (neg ? "-" : "") + m + "e" + (exp < 0 ? "-" : "+") + String(Math.abs(exp)).padStart(2, "0");
  }
  let s: string;
  if (exp >= 0) { const fr = sig.slice(exp + 1); s = sig.slice(0, exp + 1) + (fr ? "." + fr : ""); }
  else s = "0." + "0".repeat(-exp - 1) + sig;
  if (s.includes(".")) s = s.replace(/\.?0+$/, "");
  return (neg ? "-" : "") + s;
}
/** Python "%+g" */
export const fmtSignedG = (x: number): string => (x >= 0 && !Object.is(x, -0) ? "+" : "") + fmtG(x);

/** Python repr(float) / json.dumps(float) */
export function pyFloatRepr(x: number): string {
  if (isNaN(x)) return "NaN";
  if (!isFinite(x)) return x > 0 ? "Infinity" : "-Infinity";
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const [m, e] = x.toExponential().split("e"); const exp = Number(e);
  const neg = m.startsWith("-"); const digs = m.replace("-", "").replace(".", "");
  let s: string;
  if (exp < -4 || exp >= 16) s = digs[0] + (digs.length > 1 ? "." + digs.slice(1) : "") + "e" + (exp < 0 ? "-" : "+") + String(Math.abs(exp)).padStart(2, "0");
  else if (exp >= 0) { const ip = digs.slice(0, exp + 1).padEnd(exp + 1, "0"), fp = digs.slice(exp + 1); s = ip + "." + (fp || "0"); }
  else s = "0." + "0".repeat(-exp - 1) + digs;
  return (neg ? "-" : "") + s;
}

/** Python 取模（结果与除数同号）：sim.py 中 e["due"] % 3 在 due<0 时必须用它 */
export const pyMod = (a: number, b: number): number => ((a % b) + b) % b;
/** Python // 整除（向下取整） */
export const pyFloorDiv = (a: number, b: number): number => Math.floor(a / b);

/* ------------------------------------------------------------------ */
/* 3. int / float 标记（§5.3.3）                                        */
/* ------------------------------------------------------------------ */
export class PyFloat { constructor(readonly f: number) {} valueOf() { return this.f; } }
export type PyNum = number | PyFloat;            // number = Python int
export const isF = (v: unknown): v is PyFloat => v instanceof PyFloat;
export const val = (v: PyNum): number => (isF(v) ? v.f : v);
export const F = (x: number) => new PyFloat(x);
const lift = (a: PyNum, b: PyNum, x: number): PyNum => (isF(a) || isF(b) ? F(x) : x);
export const add = (a: PyNum, b: PyNum) => lift(a, b, val(a) + val(b));
export const sub = (a: PyNum, b: PyNum) => lift(a, b, val(a) - val(b));
export const mul = (a: PyNum, b: PyNum) => lift(a, b, val(a) * val(b));
export const div = (a: PyNum, b: PyNum) => F(val(a) / val(b));          // Python 3 的 / 恒为 float
export const r1F = (a: PyNum) => F(r1(val(a)));                         // r1 恒为 float
export const round0 = (a: PyNum) => pyRound0(val(a));                    // round() 恒为 int
/** Python max/min：返回胜出那个原值（保留类型）；相等时返回第一个 */
export const pyMax = (...xs: PyNum[]) => xs.reduce((m, x) => (val(x) > val(m) ? x : m));
export const pyMin = (...xs: PyNum[]) => xs.reduce((m, x) => (val(x) < val(m) ? x : m));
/** "%s" % v 与 str(v) */
export const pyStr = (v: PyNum): string => (isF(v) ? pyFloatRepr(v.f) : String(v));

/* ------------------------------------------------------------------ */
/* 4. JSON：无损读取（保留 int/float）与 Python 风格输出                  */
/* ------------------------------------------------------------------ */
/** 解析 Python 写出的 JSON；含 . / e / E 的数字字面量 → PyFloat */
export function parsePyJson(text: string): unknown {
  let i = 0;
  const ws = () => { while (i < text.length && " \t\n\r".includes(text[i])) i++; };
  const val_ = (): unknown => {
    ws(); const c = text[i];
    if (c === "{") { i++; const o: Record<string, unknown> = {}; ws(); if (text[i] === "}") { i++; return o; }
      for (;;) { ws(); const k = str(); ws(); i++; /* : */ o[k] = val_(); ws(); if (text[i] === ",") { i++; continue; } i++; return o; } }
    if (c === "[") { i++; const a: unknown[] = []; ws(); if (text[i] === "]") { i++; return a; }
      for (;;) { a.push(val_()); ws(); if (text[i] === ",") { i++; continue; } i++; return a; } }
    if (c === '"') return str();
    if (text.startsWith("true", i)) { i += 4; return true; }
    if (text.startsWith("false", i)) { i += 5; return false; }
    if (text.startsWith("null", i)) { i += 4; return null; }
    if (text.startsWith("NaN", i)) { i += 3; return F(NaN); }
    if (text.startsWith("Infinity", i)) { i += 8; return F(Infinity); }
    if (text.startsWith("-Infinity", i)) { i += 9; return F(-Infinity); }
    const m = /^-?\d+(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i))!; i += m[0].length;
    return m[1] || m[2] ? F(Number(m[0])) : Number(m[0]);
  };
  const str = (): string => { const start = i; i++;
    while (text[i] !== '"') { if (text[i] === "\\") i++; i++; }
    i++; return JSON.parse(text.slice(start, i)); };
  const out = val_(); return out;
}
/** json.dumps(v, ensure_ascii=False, separators=(",",":")) */
export function dumpsPy(v: unknown): string {
  if (v === null) return "null";
  if (v === true) return "true"; if (v === false) return "false";
  if (isF(v)) return pyFloatRepr(v.f);
  if (typeof v === "number") return String(v);
  if (typeof v === "string") return pyJsonStr(v);
  if (Array.isArray(v)) return "[" + v.map(dumpsPy).join(",") + "]";
  return "{" + Object.entries(v as Record<string, unknown>).map(([k, x]) => pyJsonStr(k) + ":" + dumpsPy(x)).join(",") + "}";
}
/** Python json 字符串转义（ensure_ascii=False）：只转义 " \\ 与控制字符 */
function pyJsonStr(s: string): string {
  let o = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ch === '"') o += '\\"'; else if (ch === "\\") o += "\\\\";
    else if (ch === "\n") o += "\\n"; else if (ch === "\r") o += "\\r"; else if (ch === "\t") o += "\\t";
    else if (ch === "\b") o += "\\b"; else if (ch === "\f") o += "\\f";
    else if (c < 0x20) o += "\\u" + c.toString(16).padStart(4, "0");
    else o += ch;
  }
  return o + '"';
}
/** sim.py:dumps_world —— 顶层键分行，active 每项一行 */
export function dumpsWorld(w: Record<string, unknown>): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(w)) {
    if (k === "active") lines.push('"active":[\n  ' + (v as unknown[]).map(dumpsPy).join(",\n  ") + "\n]");
    else lines.push(pyJsonStr(k) + ":" + dumpsPy(v));
  }
  return "{\n" + lines.join(",\n") + "\n}\n";
}
