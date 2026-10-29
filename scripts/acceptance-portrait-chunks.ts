#!/usr/bin/env tsx
/**
 * 大归档分片恢复的 **真实 HTTP** 验收（审阅 R17-1）。
 *
 * 为什么要有这条：单测里 handler 是直接调用的，跨不过 HTTP 那一层
 * （multipart 解析、体积限制、信封、状态码）。审阅就是用真实 export / import
 * handler 复现的「4.3 MB 归档导不进去」，所以补修也得在真 HTTP 上验。
 *
 * 用法：
 *   DATABASE_URL=… npx tsx scripts/seed-legacy-save.ts "分片验收" --harem
 *   npm run dev
 *   BASE=http://localhost:3000 SAVE=<id> npx tsx scripts/acceptance-portrait-chunks.ts
 *
 * 退出码 0 全过；1 有失败。
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const BASE = process.env.BASE ?? "http://localhost:3000";
const SAVE = process.env.SAVE ?? "";

const results: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

interface Envelope<T> {
  ok: boolean;
  code: number;
  data?: T;
  error?: string;
}

/** 生成一张可解码的 600×900 PNG（约 1.6 MB），写到临时文件避免 stdout 缓冲上限。 */
function bigPng(seed: number): Buffer {
  const dir = mkdtempSync(path.join(tmpdir(), "xchao-png-"));
  const file = path.join(dir, `p${seed}.png`);
  const code = [
    "import struct, zlib, random, sys",
    "r = random.Random(int(sys.argv[1]))",
    "raw = b''.join(b'\\x00' + r.randbytes(1800) for _ in range(900))",
    "def c(t, b): return struct.pack('>I', len(b)) + t + b + struct.pack('>I', zlib.crc32(t + b) & 0xffffffff)",
    "open(sys.argv[2], 'wb').write(b'\\x89PNG\\r\\n\\x1a\\n'",
    "  + c(b'IHDR', struct.pack('>IIBBBBB', 600, 900, 8, 2, 0, 0, 0))",
    "  + c(b'IDAT', zlib.compress(raw, 9)) + c(b'IEND', b''))",
  ].join("\n");
  execFileSync("python3", ["-c", code, String(seed), file], { stdio: "ignore" });
  return readFileSync(file);
}

async function uploadPortrait(character: string, outfit: string, bytes: Buffer): Promise<boolean> {
  const form = new FormData();
  form.set("character", character);
  form.set("outfit", outfit);
  form.set("select", outfit === "朝服" ? "true" : "false");
  form.set("file", new File([new Uint8Array(bytes)], `${outfit}.png`, { type: "image/png" }));
  const res = await fetch(`${BASE}/api/saves/${SAVE}/portraits`, { method: "POST", body: form });
  const body = (await res.json()) as Envelope<unknown>;
  if (!body.ok) console.log(`      上传 ${outfit} 失败：${body.error ?? res.status}`);
  return body.ok;
}

async function main(): Promise<void> {
  if (!SAVE) throw new Error("须给 SAVE（存档 id）");

  const p1 = bigPng(17);
  const p2 = bigPng(29);
  check("前置：两张测试图都是约 1.6 MB 的合法尺寸", p1.length > 1_500_000 && p1.length < 3 * 1024 * 1024,
    `p1=${p1.length} p2=${p2.length}`);

  check("前置：第一套上传成功", await uploadPortrait("苏婉诗", "朝服", p1));
  check("前置：第二套上传成功", await uploadPortrait("苏婉诗", "常服", p2));

  // ── 导出归档（默认 format=archive）──
  const exportRes = await fetch(`${BASE}/api/saves/${SAVE}/export`);
  const archive = Buffer.from(await exportRes.arrayBuffer());
  check("导出返回完整归档", exportRes.status === 200 && archive.length > 0, `${archive.length} 字节`);
  check("归档超过一次性入口上限（4 MB）——问题真实存在", archive.length > 4 * 1024 * 1024, `${archive.length} 字节`);

  // ── 一次性导入应当被明确拒绝并指路（不是静默失败）──
  {
    const form = new FormData();
    form.set("file", new File([new Uint8Array(archive)], "big.xchao.json", { type: "application/json" }));
    const res = await fetch(`${BASE}/api/saves/import`, { method: "POST", body: form });
    const body = (await res.json()) as Envelope<unknown>;
    check("一次性导入超大归档 → 400 且提示改用分片",
      res.status === 400 && Boolean(body.error?.includes("分片")), `HTTP ${res.status}`);
  }

  // ── 分片导入 ──
  const CHUNK = 2 * 1024 * 1024;
  const chunks: Buffer[] = [];
  for (let i = 0; i < archive.length; i += CHUNK) chunks.push(archive.subarray(i, Math.min(i + CHUNK, archive.length)));
  check("切成多片，每片 ≤ 2 MB", chunks.length > 1 && chunks.every((c) => c.length <= CHUNK), `${chunks.length} 片`);

  const begin = await fetch(`${BASE}/api/saves/import`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ phase: "begin", totalChunks: chunks.length, name: "分片恢复" }),
  });
  const beginBody = (await begin.json()) as Envelope<{ importId: string }>;
  check("begin 拿到 importId", beginBody.ok && Boolean(beginBody.data?.importId));
  const importId = beginBody.data!.importId;

  let sentOk = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    const form = new FormData();
    form.set("phase", "chunk");
    form.set("importId", importId);
    form.set("index", String(i));
    form.set("file", new File([new Uint8Array(chunks[i]!)], `part-${i}`));
    const res = await fetch(`${BASE}/api/saves/import`, { method: "POST", body: form });
    const body = (await res.json()) as Envelope<{ received: number }>;
    if (body.ok && body.data?.received === i + 1) sentOk += 1;
    else console.log(`      第 ${i} 片失败：${body.error ?? res.status}`);
  }
  check(`全部 ${chunks.length} 片按序接收`, sentOk === chunks.length, `成功 ${sentOk} 片`);

  const commit = await fetch(`${BASE}/api/saves/import`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ phase: "commit", importId }),
  });
  const commitBody = (await commit.json()) as Envelope<{
    id: string; portraits: number; unmapped: unknown[]; format: string; turn: number;
  }>;
  check("commit 成功", commitBody.ok, commitBody.error ?? "");
  check("恢复出的图库是 2 套", commitBody.data?.portraits === 2, `${commitBody.data?.portraits} 套`);
  check("没有 unmapped（人物关联全部恢复）", (commitBody.data?.unmapped ?? []).length === 0);
  check("格式识别为 archive", commitBody.data?.format === "archive");

  const newId = commitBody.data!.id;

  // ── 核对新档 ──
  const orgRes = await fetch(`${BASE}/api/saves/${newId}/organization`);
  const org = (await orgRes.json()) as Envelope<{ characters: { id: string; engineName: string }[] }>;
  const su = org.data!.characters.find((c) => c.engineName === "苏婉诗")!;

  const libRes = await fetch(`${BASE}/api/saves/${newId}/portraits?character=${encodeURIComponent(su.id)}`);
  const lib = (await libRes.json()) as Envelope<{
    library: { current: { outfit: string; id: string } | null; all: { outfit: string; id: string; path: string }[] };
  }>;
  const all = lib.data!.library.all;
  check("按新档稳定 ID 查得到 2 套", all.length === 2, `套数=${all.length}`);
  check("标签完整（朝服 / 常服）", all.map((r) => r.outfit).sort().join(",") === "常服,朝服",
    all.map((r) => r.outfit).join("、"));
  check("当前选择仍是朝服", lib.data!.library.current?.outfit === "朝服",
    `current=${lib.data!.library.current?.outfit ?? "(空)"}`);

  // 图片字节真的能读回（不是只有元数据）
  let bytesOk = 0;
  for (const r of all) {
    const res = await fetch(`${BASE}/api/saves/${newId}/portraits/${r.id}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (res.status === 200 && buf.length > 1_500_000) bytesOk += 1;
  }
  check("两套图片字节都能读回（>1.5 MB）", bytesOk === 2, `${bytesOk} 套可读`);

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，${failed.length} 未过` : ""}`);
  process.exit(failed.length === 0 ? 0 : 1);
}

void main();
