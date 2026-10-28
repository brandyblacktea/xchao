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
 *   B. 手上没有仓库（更常见的场景）——把下面这段存成 `/tmp/cpd.mjs` 再跑，
 *      逻辑与 A 相同，只是省掉 import：
 *
 *        const arg=(n)=>{const i=process.argv.indexOf(`--${n}`);return i>=0?process.argv[i+1]:null};
 *        const probe=async(u)=>{try{const r=await fetch(u.replace(/\/+$/,"")+"/api/health?db=1",{signal:AbortSignal.timeout(15000)});
 *          if(!r.ok)return{reachable:false,reason:`HTTP ${r.status}`};return(await r.json()).dbProbe??null}
 *          catch(e){return{reachable:false,reason:String(e)}}};
 *        const [a,b]=await Promise.all([probe(arg("prod")??"https://xchao-alpha.vercel.app"),probe(arg("preview"))]);
 *        const s=(l,p)=>!p?`${l}  无 dbProbe（该部署还没有 ?db=1 探针）`:`${l}  fp=${p.fingerprint??"—"} sysid=${p.hasSysid??"—"} saves=${p.saves??"—"}`;
 *        console.log(s("生产",a));console.log(s("预览",b));
 *        const v=!a||!b?"unknown":(!a.reachable||!b.reachable)?"unknown":(!a.fingerprint||!b.fingerprint)?"unknown":
 *          (a.fingerprint===b.fingerprint?"shared":"isolated");
 *        console.log("结论："+v);process.exit(v==="isolated"?0:1);
 *
 * 为什么要先查这个：`spec/运维现状.md` §4 记着预览与生产共用同一个 Neon 库。
 * 共用的话，**预览上的任何写入都会落进生产数据**——建档、下旨、存玩家 API key
 * 全都算，而且两边 `APP_SECRET` 不同、解不开对方存的 key。
 * 所以在做「预览写入与调度测试」之前必须先证明两边不是一个库；证不了就不能写。
 *
 * 判据来自 `GET /api/health?db=1` 的 `dbProbe.fingerprint`（只读探针）：
 * - 指纹相同   → shared   → **禁止做预览写入测试**
 * - 指纹不同   → isolated → 可以继续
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
      (weak
        ? "\n注意：有一侧取不到 system_identifier，指纹只靠内容差异区分，判据弱一档；建议连做两次写入后再比一次。"
        : ""),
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
      ? `${label}  （无 dbProbe → 该部署还没有 ?db=1 探针，先合并 PR #5）`
      : `${label}  fingerprint=${p.fingerprint ?? "—"} hasSysid=${p.hasSysid ?? "—"} ` +
        `users=${p.users ?? "—"} saves=${p.saves ?? "—"} events=${p.events ?? "—"}`;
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
