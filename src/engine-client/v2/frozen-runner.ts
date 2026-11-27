import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { engineChildEnv } from "../child-env";
import { StateDeltaV2Error } from "./protocol";

export interface LocalTestHostFaults {
  /** 冻结子进程启动前钩子（如同步栅栏）。 */
  onBeforeHostSpawn?: () => Promise<void> | void;
  /** 冻结子进程运行期间钩子（用于证明另一条 PG 连接此时可取 save FOR UPDATE NOWAIT）。 */
  onDuringHostRun?: () => Promise<void> | void;
  /** 在 execute 返回响应前直接切断回环 TCP 套接字，模拟提交前断线。 */
  abortBeforeExecuteResponse?: boolean;
  /** 模拟宿主篡改某个选中文件字节。 */
  mutateOutputFile?: { path: string; content: Buffer };
  /** 模拟宿主在工作区新增额外文件。 */
  addExtraOutputFile?: { path: string; content: Buffer };
  /** 模拟宿主删除某个选中文件。 */
  dropOutputFile?: string;
  /** 模拟某片输出分片字节被破坏（SHA 不匹配）。 */
  corruptOutputChunkIndex?: number;
  /** 模拟某片输出分片缺失。 */
  omitOutputChunkIndex?: number;
  /** 模拟非零退出码。 */
  overrideExitCode?: number;
  /** 模拟非空 stderr。 */
  overrideStderr?: Buffer;
  /** 模拟非合法 UTF-8 stdout 字节。 */
  overrideStdoutBytes?: Buffer;
  /** 模拟控制面响应超过 3,000,000 B JSON 限额。 */
  oversizeControlResponse?: boolean;
  /** 人为拖延执行时长（毫秒），用于测试单调截止超时。 */
  delayMs?: number;
  /** 模拟持续分段慢速输出合法 JSON 正文（验证 R4 绝对单调截止不被空闲计时器重置）。 */
  trickleExecuteResponse?: { chunks: number; intervalMs: number };
}

export interface LocalTestHostStats {
  hostSpawnCount: number;
  requestsCount: number;
  maxRequestJsonBytes: number;
  maxResponseJsonBytes: number;
}

/** 在隔离目录运行固定冻结命令 `sim.py --world <workDir>/world.json status`（零数据库依赖）。 */
export async function runFrozenStatusProcess(input: {
  pythonBin: string;
  artifactDir: string;
  workDir: string;
  timeoutMs: number;
  onDuringHostRun?: () => Promise<void> | void;
}): Promise<{ exitCode: number; stdoutBytes: Buffer; stderrBytes: Buffer }> {
  const simScript = path.join(input.artifactDir, "sim.py");
  const worldPath = path.join(input.workDir, "world.json");
  if (!fs.existsSync(simScript)) {
    throw new StateDeltaV2Error("INVALID_BINDING", `冻结制品目录缺少 sim.py：${input.artifactDir}`);
  }
  if (!fs.existsSync(worldPath)) {
    throw new StateDeltaV2Error("INVALID_REQUEST", "封存工作区缺少 world.json");
  }

  return new Promise((resolve, reject) => {
    const child = spawn(input.pythonBin, [simScript, "--world", worldPath, "status"], {
      cwd: input.workDir,
      env: engineChildEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutParts: Buffer[] = [];
    const stderrParts: Buffer[] = [];
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, Math.max(1, input.timeoutMs));

    let duringHookPromise: Promise<void> = Promise.resolve();
    if (input.onDuringHostRun) {
      duringHookPromise = Promise.resolve()
        .then(() => input.onDuringHostRun!())
        .catch((err) => {
          child.kill("SIGKILL");
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err);
          }
        });
    }

    child.stdout.on("data", (chunk: Buffer) => stdoutParts.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrParts.push(chunk));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new StateDeltaV2Error("ENGINE_FAILED", `启动冻结宿主进程失败：${err.message}`));
    });
    child.on("close", (code) => {
      void duringHookPromise.then(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (timedOut) {
          reject(new StateDeltaV2Error("ATTEMPT_DEADLINE", "冻结宿主 status 执行超过单调截止时间"));
          return;
        }
        resolve({
          exitCode: code ?? 1,
          stdoutBytes: Buffer.concat(stdoutParts),
          stderrBytes: Buffer.concat(stderrParts),
        });
      });
    });
  });
}
