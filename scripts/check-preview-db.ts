#!/usr/bin/env node
/**
 * 预览库隔离核查：比对两个部署的库指纹，判定它们是否指向同一个库。
 *
 * 用法：
 *   npx tsx scripts/check-preview-db.ts \
 *     --prod   https://xchao-alpha.vercel.app \
 *     --preview https://xchao-git-<branch>-<team>.vercel.app
 *
 * 为什么需要它：`spec/运维现状.md` §4 记着「预览与生产眼下共用同一个 Neon 库」。
 * 共用的话，**预览上的任何写入都会落进生产数据**——建档、下旨、存玩家 API key
 * 全都算，而且两边 `APP_SECRET` 不同、解不开对方存的 key。所以在做「预览写入与
 * 调度测试」之前，必须先证明两边不是一个库；证不了就不能写。
 *
 * 判据来自 `GET /api/health?db=1` 的 `dbProbe.fingerprint`（只读探针，
 * 见 `src/app/api/health/route.ts`）：
 * - 指纹**相同** → 同一个库 → **不安全，禁止做预览写入测试**
 * - 指纹**不同** → 已隔离 → 可以继续
 * - 任一侧没有 `dbProbe` → 探针还没部署 → **无法判定**（不是"通过"）
 *
 * 退出码：0 = 已隔离可测；1 = 共用或无法判定（都不该往下做写入测试）。
 */

export interface DbProbe {
  probed: boolean;
  reachable: boolean;
  fingerprint?: string;
  hasSysid?: boolean;
  users?: number;
  saves?: number;
  events?: number;
  reason?: string;
}

export interface Verdict {
  /** isolated = 已隔离可测；shared = 同一个库；unknown = 判不了 */
  verdict: "isolated" | "shared" | "unknown";
  message: string;
  prod?: DbProbe;
  preview?: DbProbe;
}

async function probe(baseUrl: string, timeoutMs = 15000): Promise<DbProbe | null> {
  const base = baseUrl.replace(/\/+$/, "");
  try {
    const res = await fetch(`${base}/api/health?db=1`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { probed: false, reachable: false, reason: `HTTP ${res.status}` };
    const body = (await res.json()) as { dbProbe?: DbProbe };
    return body.dbProbe ?? null;
  } catch (err) {
    return { probed: false, reachable: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/** 纯判定逻辑（可单测）：两侧探针结果 → 结论。 */
export function decide(prod: DbProbe | null, preview: DbProbe | null): Verdict {
  if (!prod || !preview) {
    return {
      verdict: "unknown",
      message: "至少一侧没有返回 dbProbe——探针还没部署到那里（这不是「通过」，是「没测成」）",
      prod: prod ?? undefined,
      preview: preview ?? undefined,
    };
  }
  if (!prod.reachable || !preview.reachable) {
    const which = !prod.reachable ? "生产" : "预览";
    return {
      verdict: "unknown",
      message: `${which}端探针连不上库：${(!prod.reachable ? prod : preview).reason ?? "原因不详"}`,
      prod,
      preview,
    };
  }
  // 指纹**必须两侧都非空**才谈得上「不同」。
  // 少了这一条，空指纹（探针返回了但没算出/被裁剪）会被当成「不一样」，
  // 判成 isolated —— 那是 fail open，比判不了更坏。
  if (!prod.fingerprint || !preview.fingerprint) {
    return {
      verdict: "unknown",
      message: "有一侧没拿到指纹（dbProbe.fingerprint 为空），无法判定是否同一个库",
      prod,
      preview,
    };
  }
  if (prod.fingerprint === preview.fingerprint) {
    return {
      verdict: "shared",
      message:
        `两侧指纹相同（${prod.fingerprint}）——**预览与生产是同一个库**。` +
        "禁止在预览上做任何写入测试（建档/下旨/存 key 都会落进生产数据）。",
      prod,
      preview,
    };
  }
  const weak = !prod.hasSysid || !preview.hasSysid;
  return {
    verdict: "isolated",
    message:
      `两侧指纹不同（生产 ${prod.fingerprint} / 预览 ${preview.fingerprint}）——已隔离，可以做预览写入与调度测试。` +
      (weak ? "\n注意：有一侧取不到 system_identifier，指纹只靠内容差异区分，判据弱一档；建议连做两次写入后再比一次。" : ""),
    prod,
    preview,
  };
}

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? null) : null;
}

async function main(): Promise<void> {
  const prodUrl = arg("prod") ?? "https://xchao-alpha.vercel.app";
  const previewUrl = arg("preview");
  if (!previewUrl) {
    console.error("用法：tsx scripts/check-preview-db.ts --prod <url> --preview <url>");
    process.exit(2);
  }

  console.log(`生产  ${prodUrl}`);
  console.log(`预览  ${previewUrl}`);
  const [prod, preview] = await Promise.all([probe(prodUrl), probe(previewUrl)]);
  const v = decide(prod, preview);

  const line = (label: string, p: DbProbe | null): string =>
    !p
      ? `${label}  （无 dbProbe）`
      : `${label}  fingerprint=${p.fingerprint ?? "—"} hasSysid=${p.hasSysid ?? "—"} ` +
        `users=${p.users ?? "—"} saves=${p.saves ?? "—"} events=${p.events ?? "—"}`;
  console.log("\n" + line("生产", prod));
  console.log(line("预览", preview));
  console.log(`\n结论：${v.verdict}\n${v.message}`);

  process.exit(v.verdict === "isolated" ? 0 : 1);
}

// 只在直接执行时跑；被测试 import 时不触发（否则 process.exit 会把测试进程带走）
if (process.argv[1]?.includes("check-preview-db")) void main();
