#!/usr/bin/env node
/**
 * 预览库隔离核查：比对两个部署的库指纹，判定是否指向同一个库。
 *
 * **零依赖**——只用全局 `fetch`，`node` 直接跑，不需要 tsx、不需要 node_modules、
 * 不需要在仓库根目录。但本仓库是**私有**的，`raw.githubusercontent.com` 匿名取不到，
 * 所以拿它的两条路：
 *
 *   A. 已在仓库里（clone 过、或在本分支）：
 *        node scripts/check-preview-db.mjs \
 *          --prod https://xchao-alpha.vercel.app --preview https://<预览域名>
 *
 *   B. 没有仓库时，下载本文件或复制完整文件运行，不能另写简化判据。
 *
 * 为什么要先查这个：`spec/运维现状.md` §4 记着预览与生产共用同一个 Neon 库。
 * 共用的话，**预览上的任何写入都会落进生产数据**——建档、下旨、存玩家 API key
 * 全都算，而且两边 `APP_SECRET` 不同、解不开对方存的 key。
 * 所以在做「预览写入与调度测试」之前必须先证明两边不是一个库；证不了就不能写。
 *
 * 判据来自 `GET /api/health?db=1` 的 `dbProbe.fingerprint`（只读探针）：
 * - 稳定指纹相同 → shared（同源或共享，尚未证实隔离）→ 禁止预览写入
 * - 两侧均有稳定身份且指纹不同 → isolated → 可以继续
 * - 缺少稳定身份 → unknown → 不能用内容差异证明隔离
 * - 任一侧没有 dbProbe → unknown → **这不是通过，是没测成**
 *
 * 退出码：0 只有 isolated 才给；1 = shared/unknown（都不该往下做写入测试）。
 */

/** 纯判定（导出的形式便于单测；此文件也可被 import）。 */
export function decide(prod, preview) {
  const unknown = (message) => ({ verdict: "unknown", message, prod: prod ?? undefined, preview: preview ?? undefined });

  if (!prod || !preview) {
    return unknown("至少一侧没有返回 dbProbe——探针还没部署到那里（这不是「通过」，是「没测成」）");
  }
  if (!prod.reachable || !preview.reachable) {
    const which = !prod.reachable ? "生产" : "预览";
    const bad = !prod.reachable ? prod : preview;
    return unknown(`${which}端探针连不上库：${bad.reason ?? "原因不详"}`);
  }
  // 指纹必须两侧都非空才谈得上「不同」。少了这条，空指纹会被当成「不一样」
  // 判成 isolated —— 那是 fail open，比判不了更坏。
  if (!prod.fingerprint || !preview.fingerprint) {
    return unknown("有一侧没拿到指纹（dbProbe.fingerprint 为空），无法判定是否同一个库");
  }
  if (!prod.probed || !preview.probed || !prod.hasSysid || !preview.hasSysid) {
    return unknown("至少一侧缺少稳定数据库身份，不能用行数或内容差异证明隔离；禁止预览写入测试");
  }
  if (prod.fingerprint === preview.fingerprint) {
    // 指纹相同 = 稳定身份相同。但这**不足以**断言「同一个库」：
    // Neon 的分支是同一实例上的克隆，很可能共享 system_identifier、库名也同为
    // neondb。此时要看连接端点——每个分支有自己的 compute，域名不同。
    const sameEndpoint = Boolean(prod.endpoint) && prod.endpoint === preview.endpoint;

    if (prod.endpoint && preview.endpoint && !sameEndpoint) {
      return {
        verdict: "isolated",
        message:
          `稳定身份相同（${prod.fingerprint}），但**连接端点不同**` +
          `（${prod.endpoint} ≠ ${preview.endpoint}）——这是同一实例的不同分支，已隔离。` +
          "可以做预览写入与调度测试。\n" +
          "注意：这种情形下 fingerprint 分不出隔离，判据靠 endpoint；" +
          "若日后预览换了 endpoint（重建分支/换 region），会短暂回落为 shared，属正常。",
        prod,
        preview,
      };
    }

    return {
      verdict: "shared",
      message:
        `两侧指纹相同（${prod.fingerprint}）` +
        (sameEndpoint ? `且连接端点也相同（${prod.endpoint}）` : "，端点无法区分") +
        `——**很可能就是同一个库**。禁止在预览上做任何写入测试` +
        "（尚不能排除建档/下旨/存 key 落进生产数据）。",
      prod,
      preview,
    };
  }
  return {
    verdict: "isolated",
    message:
      `两侧指纹不同（生产 ${prod.fingerprint} / 预览 ${preview.fingerprint}）——稳定数据库身份不同，已隔离，可以做预览写入与调度测试。`,
    prod,
    preview,
  };
}

async function probe(baseUrl, timeoutMs = 15000) {
  const base = String(baseUrl).replace(/\/+$/, "");
  try {
    const res = await fetch(`${base}/api/health?db=1`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { probed: false, reachable: false, reason: `HTTP ${res.status}` };
    const body = await res.json();
    return body.dbProbe ?? null;
  } catch (err) {
    return { probed: false, reachable: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? null) : null;
}

async function main() {
  const prodUrl = arg("prod") ?? "https://xchao-alpha.vercel.app";
  const previewUrl = arg("preview");
  if (!previewUrl) {
    console.error("用法：node check-preview-db.mjs --prod <生产URL> --preview <预览URL>");
    process.exit(2);
  }

  console.log(`生产  ${prodUrl}`);
  console.log(`预览  ${previewUrl}`);
  const [prod, preview] = await Promise.all([probe(prodUrl), probe(previewUrl)]);
  const v = decide(prod, preview);

  const line = (label, p) =>
    !p
      ? `${label}  （无 dbProbe → 该部署还没有 ?db=1 探针）`
      : `${label}  fingerprint=${p.fingerprint ?? "—"} endpoint=${p.endpoint ?? "—"} ` +
        `hasSysid=${p.hasSysid ?? "—"} users=${p.users ?? "—"} saves=${p.saves ?? "—"} events=${p.events ?? "—"}`;
  console.log("\n" + line("生产", prod));
  console.log(line("预览", preview));
  console.log(`\n结论：${v.verdict}\n${v.message}`);

  process.exit(v.verdict === "isolated" ? 0 : 1);
}

// 只在直接执行时跑 main（被 import 时不触发）
if (process.argv[1] && !process.argv[1].endsWith("preview-db-isolation.test.ts")) {
  const isDirectRun = /check-preview-db\.(mjs|ts)$/.test(process.argv[1]);
  if (isDirectRun) void main();
}
