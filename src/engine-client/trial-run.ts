/**
 * 引擎试跑客户端（T07 组织经营与预检 · 裁决 2026-11-08）。
 *
 * 契约：
 * 1. 纯只读调用：按需读取存档目录文件，送入引擎无状态试跑；
 * 2. 彻底丢弃返回的所有文件（files/manifest），返回类型层面不可写回；
 * 3. 不拿存档锁、不开写事务、不动 save.version、不写 save_file；
 * 4. 引擎不可达或调用异常时返回明确的 status: "unreachable"。
 */

import { getDb, type Db } from "@/db";
import { callEngine } from "./client";
import type { Tx } from "./dir";
import { loadEngineTransportFiles } from "./transport-delta";

export interface TrialRunSuccess {
  status: "ok";
  rc: number;
  stdout: string;
  stderr: string;
}

export interface TrialRunUnreachable {
  status: "unreachable";
  error: string;
}

export type TrialRunResult = TrialRunSuccess | TrialRunUnreachable;

export interface TrialRunOptions {
  saveId: string;
  argv: string[];
  dbOrTx?: Db | Tx;
  timeout?: number;
  artifactId?: string;
}

/**
 * 用完全相同的 argv 读存档文件并调引擎试跑一次，丢弃所有写回文件。
 * 与正常执行（dispatch/runInSaveTx）走同一个装载函数，送入集合完全一致。
 */
export async function trialRunEngine(options: TrialRunOptions): Promise<TrialRunResult> {
  const db = options.dbOrTx ?? getDb();
  try {
    const transport = await loadEngineTransportFiles(db as any, options.saveId, {
      artifactId: options.artifactId,
    });
    if (!transport.loadedFiles["world.json"]) {
      throw new Error(`存档 ${options.saveId} 缺失 world.json，无法进行引擎试跑`);
    }
    const res = await callEngine({
      argv: options.argv,
      files: transport.payload,
      timeout: options.timeout ?? 15,
      artifactId: transport.artifactId,
    });
    return {
      status: "ok",
      rc: res.code,
      stdout: res.stdout,
      stderr: res.stderr,
    };
  } catch (err: unknown) {
    const rawError = err instanceof Error ? err.message : String(err);
    const isPayloadTooLarge =
      rawError.includes("413") ||
      rawError.includes("FUNCTION_PAYLOAD_TOO_LARGE") ||
      rawError.includes("Request Entity Too Large") ||
      rawError.includes("Payload Too Large") ||
      rawError.includes("存档过大");
    return {
      status: "unreachable",
      error: isPayloadTooLarge ? "存档过大，无法试跑" : rawError,
    };
  }
}

