import { createInterface } from "node:readline";

import type { LocalTestHostFaults } from "./local-test-adapter";
import {
  findSensitiveEnvKeys,
  startAuthenticatedReadOnlyStatusHost,
  type AuthenticatedReadOnlyStatusHost,
} from "./host-auth";

const IPC_PREFIX = "__XCHAO_IPC__:";

interface HostProcessStartupConfig {
  tls: { serverCertPem: string; serverKeyPem: string };
  peerId: string;
  serviceTokenSha256: string;
  allowedArtifactIds: string[];
  artifactCapabilities: Record<string, string[]>;
  hostCapabilities?: string[];
  workRootDir?: string;
  pythonBin?: string;
  rootDir?: string;
  maxAttemptMs?: number;
  opTokenTtlMs?: number;
  faults?: LocalTestHostFaults;
}

type HostControlCommand =
  | { id: string; type: "setFaults"; faults: LocalTestHostFaults }
  | { id: string; type: "getStats" }
  | { id: string; type: "getAuditLogs" }
  | { id: string; type: "getJobInputChunkCount"; jobId: string }
  | { id: string; type: "waitForActiveBodyRead"; kind: "input" | "execute" }
  | { id: string; type: "advanceClockMs"; deltaMs: number }
  | { id: string; type: "shutdown" };

function sendIpc(payload: unknown): void {
  process.stdout.write(`${IPC_PREFIX}${JSON.stringify(payload)}\n`);
}

async function main(): Promise<void> {
  const leakedEnvKeys = findSensitiveEnvKeys(process.env);
  let clockOffsetMs = 0;
  let host: AuthenticatedReadOnlyStatusHost | null = null;
  let shuttingDown = false;

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  const shutdown = async (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await host?.close();
    } catch {
      // 忽略关闭阶段非关键错误
    } finally {
      rl.close();
      process.exit(code);
    }
  };

  process.on("SIGTERM", () => void shutdown(0));
  process.on("SIGINT", () => void shutdown(0));

  let initialized = false;
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (!initialized) {
      initialized = true;
      try {
        const config = JSON.parse(trimmed) as HostProcessStartupConfig;
        host = await startAuthenticatedReadOnlyStatusHost({
          tls: config.tls,
          peerId: config.peerId,
          serviceTokenSha256: config.serviceTokenSha256,
          allowedArtifactIds: config.allowedArtifactIds,
          artifactCapabilities: config.artifactCapabilities,
          hostCapabilities: config.hostCapabilities,
          workRootDir: config.workRootDir,
          pythonBin: config.pythonBin,
          rootDir: config.rootDir,
          maxAttemptMs: config.maxAttemptMs,
          opTokenTtlMs: config.opTokenTtlMs,
          faults: config.faults,
          monotonicNow: () => performance.now() + clockOffsetMs,
        });
        sendIpc({
          type: "ready",
          pid: process.pid,
          baseUrl: host.baseUrl,
          workRootDir: host.workRootDir,
          hostCapabilities: host.hostCapabilities,
          leakedEnvKeys,
        });
      } catch (err) {
        sendIpc({
          type: "startup_error",
          message: err instanceof Error ? err.message : String(err),
        });
        await shutdown(1);
      }
      continue;
    }

    let cmd: HostControlCommand;
    try {
      cmd = JSON.parse(trimmed) as HostControlCommand;
    } catch {
      continue;
    }

    try {
      if (!host) throw new Error("宿主尚未初始化");
      if (cmd.type === "setFaults") {
        host.setFaults(cmd.faults);
        sendIpc({ type: "reply", id: cmd.id, ok: true, data: null });
      } else if (cmd.type === "getStats") {
        sendIpc({ type: "reply", id: cmd.id, ok: true, data: host.getStats() });
      } else if (cmd.type === "getAuditLogs") {
        sendIpc({ type: "reply", id: cmd.id, ok: true, data: host.getAuditLogs() });
      } else if (cmd.type === "getJobInputChunkCount") {
        sendIpc({ type: "reply", id: cmd.id, ok: true, data: host.getJobInputChunkCount(cmd.jobId) });
      } else if (cmd.type === "waitForActiveBodyRead") {
        await host.waitForActiveBodyRead(cmd.kind);
        sendIpc({ type: "reply", id: cmd.id, ok: true, data: null });
      } else if (cmd.type === "advanceClockMs") {
        clockOffsetMs += Number(cmd.deltaMs ?? 0);
        sendIpc({ type: "reply", id: cmd.id, ok: true, data: { clockOffsetMs } });
      } else if (cmd.type === "shutdown") {
        sendIpc({ type: "reply", id: cmd.id, ok: true, data: null });
        await shutdown(0);
        return;
      }
    } catch (err) {
      sendIpc({
        type: "reply",
        id: cmd.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  await shutdown(0);
}

void main();
