/**
 * 组织经营预览与引擎试跑集成服务（SPEC §4.14 与裁决 2026-11-08）。
 * 供 payload 预览路由与 payload confirm 路由共用，保证 100% 行为一致。
 */

import type { Db } from "@/db";
import { loadFiles, type Tx } from "@/engine-client/dir";
import { trialRunEngine } from "@/engine-client/trial-run";
import { findOrgModuleByVerb } from "@/lib/org-ops/registry";

export interface OrgTrialRunPreview {
  trialRun: {
    ok: boolean;
    rc?: number;
    text: string;
    host?: string | null;
    cosigner?: string | null;
    unreachable?: boolean;
    unverified?: boolean;
    error?: string | null;
  };
  undoBlocked: boolean;
  notes: string[];
  host?: string | null;
  cosigner?: string | null;
}

export async function resolveOrgTrialRun(
  saveId: string,
  argv: string[],
  dbOrTx: Db | Tx,
): Promise<OrgTrialRunPreview | null> {
  if (!Array.isArray(argv) || argv.length === 0) return null;
  const headVerb = argv[0];
  const orgMod = headVerb ? findOrgModuleByVerb(headVerb) : undefined;
  if (!orgMod) return null;

  const files = await loadFiles(dbOrTx as any, saveId, ["world.json"]);
  const world = files["world.json"] ? JSON.parse(files["world.json"].toString("utf8")) : {};
  const undoBlocked = Boolean(world.auto && world.auto.last_kind === "tick");

  const trial = await trialRunEngine({
    saveId,
    argv,
    dbOrTx,
  });

  let trialRun: OrgTrialRunPreview["trialRun"];
  let host: string | null = null;
  let cosigner: string | null = null;

  if (trial.status === "ok") {
    if (trial.rc === 0) {
      let text = trial.stdout.trim();
      try {
        const parsed = JSON.parse(trial.stdout);
        if (parsed && typeof parsed === "object") {
          if (typeof parsed["总会"] === "string") text = parsed["总会"];
        }
      } catch {}
      const bidMatch = text.match(/^(\S+)\s+竞拍置产/);
      if (bidMatch && bidMatch[1]) host = bidMatch[1];
      const cosignMatch = text.match(/，(\S+)加签/);
      if (cosignMatch && cosignMatch[1]) cosigner = cosignMatch[1];
      const sellMatch = text.match(/^(\S+)\s+主持卖股/);
      if (sellMatch && sellMatch[1]) host = sellMatch[1];
      const leaseMatch = text.match(/^(\S+)\s+招租/);
      if (leaseMatch && leaseMatch[1]) host = leaseMatch[1];
      const postMatch = text.match(/^(\S+)\s+张榜/);
      if (postMatch && postMatch[1]) host = postMatch[1];

      trialRun = {
        ok: true,
        rc: 0,
        text,
        host: host ?? null,
        cosigner: cosigner ?? null,
      };
    } else {
      let errReason = trial.stderr.trim() || trial.stdout.trim();
      try {
        const parsed = JSON.parse(trial.stdout);
        if (parsed && typeof parsed["错误"] === "string") errReason = parsed["错误"];
      } catch {}
      trialRun = {
        ok: false,
        rc: trial.rc,
        text: `引擎拒绝：${errReason}`,
        error: errReason,
        host: null,
        cosigner: null,
      };
    }
  } else {
    const opKey = argv[1];
    const opDef = orgMod.ops.find((o) => o.key === opKey);
    const fallbackHost = opDef?.resolveHost(world) ?? null;
    host = fallbackHost;
    let errDesc = trial.error;
    if (
      errDesc.includes("413") ||
      errDesc.includes("FUNCTION_PAYLOAD_TOO_LARGE") ||
      errDesc.includes("Request Entity Too Large") ||
      errDesc.includes("Payload Too Large") ||
      errDesc.includes("存档过大")
    ) {
      errDesc = "存档过大，无法试跑";
    } else {
      errDesc = errDesc.replace(/\[?FUNCTION_[A-Z_]+\]?/g, "").trim() || "引擎调用失败";
    }
    trialRun = {
      ok: false,
      unreachable: true,
      unverified: true,
      text: `引擎不可达（${errDesc}），未经引擎核对`,
      host: fallbackHost,
      cosigner: null,
    };
  }

  const notes = ["仅供参考，执行时以当时的总会账为准"];
  if (undoBlocked) notes.push("批准后此项不可收回");
  if (trialRun.unverified) notes.push("未经引擎核对");

  return {
    trialRun,
    undoBlocked,
    notes,
    host,
    cosigner,
  };
}
