/**
 * T03 切片二：跨制品独立子进程隔离分派硬验收测试（契约 §3.2/§3.5）。
 *
 * 硬验收指标：
 * 构造两个行为不同（返回不同标识常量、不同规则类别、不同事件路由及不同判定标记）的合成制品 art_A 与 art_B，
 * 在同一长生命周期服务进程中按 A → B → A → B 顺序交错及多协程高并发调用：
 * 1. sim (CLI 执行)
 * 2. meta_op (规则元数据提取)
 * 3. authority_change (职权变更判定)
 * 4. dispatch (事件抽取与分派)
 *
 * 断言：每次调用 100% 命中各自制品的代码与依赖，彻底消除 Python 进程内 sys.modules / sys.path 缓存污染。
 * 同时验证非法/未知 artifactId 与篡改 pythonTreeDigest 的 Fail-Closed 阻断机制。
 */

import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  ARTIFACT_PYTHON_FILES,
  computePythonTreeDigest,
  setCachedManifest,
} from "../src/lib/versioning/manifest";
import type { EngineManifest } from "../src/lib/versioning/schema";

const ROOT = process.cwd();
const TEST_TOKEN = "t03-isolation-test-token-secret";

let testPort = 0;
let tempDir: string;
let artifactDirA: string;
let artifactDirB: string;
let manifestPath: string;
let treeDigestA: string;
let treeDigestB: string;
let engineServerProc: ChildProcess | null = null;

function copyFile(src: string, dst: string): void {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xchao-t03-isolation-"));
  artifactDirA = path.join(tempDir, "artifacts", "art_A");
  artifactDirB = path.join(tempDir, "artifacts", "art_B");

  // 1. 分别复制 12 个 Python 文件至两个合成制品目录
  for (const rel of ARTIFACT_PYTHON_FILES) {
    const src = path.join(ROOT, rel);
    copyFile(src, path.join(artifactDirA, rel));
    copyFile(src, path.join(artifactDirB, rel));
  }

  // 2. 注入制品 A 专属行为与标识
  const simA = fs.readFileSync(path.join(artifactDirA, "sim.py"), "utf8");
  fs.writeFileSync(
    path.join(artifactDirA, "sim.py"),
    simA.replace(
      "def cmd_status(st, a):",
      'ARTIFACT_SIGNATURE = "ARTIFACT_A_ALPHA"\nTYPES.append("类型_A")\ndef cmd_status(st, a):\n    print("RUNNING_SIM_ARTIFACT_A")\n',
    ),
    "utf8",
  );
  fs.appendFileSync(
    path.join(artifactDirA, "auto.py"),
    '\nROUTE0["test_isolation_key"] = "ROUTE_A_MARKER"\n',
    "utf8",
  );
  // 在 authority_change.py 的 op() 返回中附加 marker
  const authA = fs.readFileSync(path.join(artifactDirA, "api/org/authority_change.py"), "utf8");
  fs.writeFileSync(
    path.join(artifactDirA, "api/org/authority_change.py"),
    authA.replace("def op(payload: dict) -> dict:\n", 'def op(payload: dict) -> dict:\n    if payload.get("org_op") == "test_authority":\n        return {"code": 0, "marker": "AUTH_A_MARKER"}\n'),
    "utf8",
  );
  // 在 dispatch.py 的 op() 返回中附加 marker
  const dispA = fs.readFileSync(path.join(artifactDirA, "api/org/dispatch.py"), "utf8");
  fs.writeFileSync(
    path.join(artifactDirA, "api/org/dispatch.py"),
    dispA.replace("def op(payload: dict) -> dict:\n", 'def op(payload: dict) -> dict:\n    if payload.get("org_op") == "test_dispatch":\n        return {"code": 0, "marker": "DISPATCH_A_MARKER"}\n'),
    "utf8",
  );

  // 3. 注入制品 B 专属行为与标识
  const simB = fs.readFileSync(path.join(artifactDirB, "sim.py"), "utf8");
  fs.writeFileSync(
    path.join(artifactDirB, "sim.py"),
    simB.replace(
      "def cmd_status(st, a):",
      'ARTIFACT_SIGNATURE = "ARTIFACT_B_BETA"\nTYPES.append("类型_B")\ndef cmd_status(st, a):\n    print("RUNNING_SIM_ARTIFACT_B")\n',
    ),
    "utf8",
  );
  fs.appendFileSync(
    path.join(artifactDirB, "auto.py"),
    '\nROUTE0["test_isolation_key"] = "ROUTE_B_MARKER"\n',
    "utf8",
  );
  const authB = fs.readFileSync(path.join(artifactDirB, "api/org/authority_change.py"), "utf8");
  fs.writeFileSync(
    path.join(artifactDirB, "api/org/authority_change.py"),
    authB.replace("def op(payload: dict) -> dict:\n", 'def op(payload: dict) -> dict:\n    if payload.get("org_op") == "test_authority":\n        return {"code": 0, "marker": "AUTH_B_MARKER"}\n'),
    "utf8",
  );
  const dispB = fs.readFileSync(path.join(artifactDirB, "api/org/dispatch.py"), "utf8");
  fs.writeFileSync(
    path.join(artifactDirB, "api/org/dispatch.py"),
    dispB.replace("def op(payload: dict) -> dict:\n", 'def op(payload: dict) -> dict:\n    if payload.get("org_op") == "test_dispatch":\n        return {"code": 0, "marker": "DISPATCH_B_MARKER"}\n'),
    "utf8",
  );

  // 4. 计算合成制品的 Python 树摘要
  treeDigestA = computePythonTreeDigest(artifactDirA);
  treeDigestB = computePythonTreeDigest(artifactDirB);
  expect(treeDigestA).not.toBe(treeDigestB);

  // 5. 生成测试 manifest
  const makeArtifactFilesMap = (dir: string): Record<string, string> => {
    const map: Record<string, string> = {};
    for (const rel of ARTIFACT_PYTHON_FILES) {
      const full = path.join(dir, rel);
      const buf = fs.readFileSync(full);
      map[rel] = "sha256:" + crypto.createHash("sha256").update(buf).digest("hex");
    }
    return map;
  };

  const syntheticManifest: EngineManifest = {
    schemaVersion: "v1",
    currentArtifactId: "art_A",
    artifacts: {
      art_A: {
        artifactId: "art_A",
        commitSha: "sha_synth_a",
        executionPath: artifactDirA,
        pythonFiles: makeArtifactFilesMap(artifactDirA),
        pythonTreeDigest: treeDigestA,
        tsAdapter: { id: "ts-org-v1b2-s0", digest: "sha256:synth_adapter" },
        configDigest: "sha256:synth_config_a",
        dataFormatVersions: { worldSchema: 1, orgExtSchema: 1, abmSchema: 2 },
        capabilities: {
          supportsBal: true,
          supportsLegacy: true,
          supportsOrgExt: true,
          supportsAbmV2: true,
          supportsAbmV1: false,
        },
        status: "active",
      },
      art_B: {
        artifactId: "art_B",
        commitSha: "sha_synth_b",
        executionPath: artifactDirB,
        pythonFiles: makeArtifactFilesMap(artifactDirB),
        pythonTreeDigest: treeDigestB,
        tsAdapter: { id: "ts-org-v1b2-s0", digest: "sha256:synth_adapter" },
        configDigest: "sha256:synth_config_b",
        dataFormatVersions: { worldSchema: 1, orgExtSchema: 1, abmSchema: 2 },
        capabilities: {
          supportsBal: true,
          supportsLegacy: true,
          supportsOrgExt: true,
          supportsAbmV2: true,
          supportsAbmV1: false,
        },
        status: "active",
      },
    },
  };

  manifestPath = path.join(tempDir, "engine_manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(syntheticManifest, null, 2), "utf8");

  process.env.ENGINE_MANIFEST_PATH = manifestPath;
  setCachedManifest(syntheticManifest);

  // 6. 启动常驻 Python HTTP 引擎服务，采用系统分配随机端口（ENGINE_PORT=0），彻底规避端口并发冲突（R5）
  const env = {
    ...process.env,
    ENGINE_PORT: "0",
    ENGINE_TOKEN: TEST_TOKEN,
    ENGINE_MANIFEST_PATH: manifestPath,
  };

  engineServerProc = spawn(process.env.PYTHON_BIN ?? "python3", [path.join(ROOT, "api", "engine", "index.py")], {
    env,
    cwd: ROOT,
    stdio: ["pipe", "pipe", "pipe"],
  });

  // 从服务 stdout 捕获动态端口并等待就绪（R5 随机端口消除冲突）
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Python 引擎测试服务启动超时")), 15000);
    let stdoutBuf = "";

    engineServerProc!.stdout!.on("data", (d) => {
      stdoutBuf += d.toString("utf8");
      const match = stdoutBuf.match(/engine listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (match && testPort === 0) {
        testPort = parseInt(match[1]!, 10);
        clearTimeout(timer);
        resolve();
      }
    });

    engineServerProc!.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    engineServerProc!.on("close", (code) => {
      if (testPort === 0) {
        clearTimeout(timer);
        reject(new Error(`Python 引擎服务未就绪即退出（exitCode=${code}），输出：${stdoutBuf}`));
      }
    });
  });
}, 30000);

afterAll(() => {
  if (engineServerProc) {
    engineServerProc.kill("SIGKILL");
    engineServerProc = null;
  }
  delete process.env.ENGINE_MANIFEST_PATH;
  setCachedManifest(null);
  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

async function callHttpEngine(payload: Record<string, unknown>): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${testPort}/api/engine`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${TEST_TOKEN}`,
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`HTTP 状态码 ${res.status}：${text}`);
  }
  return res.json();
}

describe("T03: 独立子进程跨制品隔离分派硬验收 (Subprocess Isolation Hard Acceptance)", { timeout: 60000 }, () => {
  it("交错调用 A → B → A → B：meta_op 每次 100% 命中各自制品的规则元数据与常量", async () => {
    const sequence = ["art_A", "art_B", "art_A", "art_B", "art_A", "art_B"];

    for (let i = 0; i < sequence.length; i++) {
      const target = sequence[i]!;
      const expectedDigest = target === "art_A" ? treeDigestA : treeDigestB;
      const expectedSignature = target === "art_A" ? "ARTIFACT_A_ALPHA" : "ARTIFACT_B_BETA";
      const expectedType = target === "art_A" ? "类型_A" : "类型_B";
      const unexpectedType = target === "art_A" ? "类型_B" : "类型_A";
      const expectedRoute = target === "art_A" ? "ROUTE_A_MARKER" : "ROUTE_B_MARKER";

      const res = await callHttpEngine({
        meta_op: true,
        artifactId: target,
        pythonTreeDigest: expectedDigest,
      });

      expect(res.code).toBe(0);
      expect(res.meta.artifactSignature).toBe(expectedSignature);
      expect(res.meta.types).toContain(expectedType);
      expect(res.meta.types).not.toContain(unexpectedType);
      expect(res.meta.route0["test_isolation_key"]).toBe(expectedRoute);
    }
  });

  it("交错调用 A → B → A → B：sim (CLI) 每次 100% 命中各自制品的代码", async () => {
    // 构造真实 world
    const worldFiles: Record<string, string> = {
      "world.json": fs.readFileSync(path.join(ROOT, "world.json")).toString("base64"),
    };

    const sequence = ["art_A", "art_B", "art_A", "art_B"];
    for (const target of sequence) {
      const expectedDigest = target === "art_A" ? treeDigestA : treeDigestB;
      const expectedSimMarker = target === "art_A" ? "RUNNING_SIM_ARTIFACT_A" : "RUNNING_SIM_ARTIFACT_B";
      const unexpectedSimMarker = target === "art_A" ? "RUNNING_SIM_ARTIFACT_B" : "RUNNING_SIM_ARTIFACT_A";

      const res = await callHttpEngine({
        argv: ["status"],
        files: worldFiles,
        artifactId: target,
        pythonTreeDigest: expectedDigest,
      });

      expect(res.code).toBe(0);
      expect(res.stdout).toContain(expectedSimMarker);
      expect(res.stdout).not.toContain(unexpectedSimMarker);
      expect(res.stdout).toContain("太仓");
    }
  });

  it("交错调用 A → B → A → B：authority_change 与 dispatch 100% 命中目标制品逻辑", async () => {
    const sequence = ["art_A", "art_B", "art_A", "art_B"];
    for (const target of sequence) {
      const expectedDigest = target === "art_A" ? treeDigestA : treeDigestB;

      // 验证 authority_change（经由 HTTP 网关 -> 宿主 runner -> 目标制品隔离执行）
      const authRes = await callHttpEngine({
        org_op: "test_authority",
        artifactId: target,
        pythonTreeDigest: expectedDigest,
      });
      const expectedAuth = target === "art_A" ? "AUTH_A_MARKER" : "AUTH_B_MARKER";
      expect(authRes.marker).toBe(expectedAuth);

      // 验证 dispatch（经由 HTTP 网关 -> 宿主 runner -> 目标制品隔离执行）
      const dispRes = await callHttpEngine({
        org_op: "test_dispatch",
        artifactId: target,
        pythonTreeDigest: expectedDigest,
      });
      const expectedDisp = target === "art_A" ? "DISPATCH_A_MARKER" : "DISPATCH_B_MARKER";
      expect(dispRes.marker).toBe(expectedDisp);
    }
  });

  it("高并发交错调用（20 个并发请求交错打向同一服务进程）：零串扰、100% 隔离", async () => {
    const tasks = Array.from({ length: 20 }, (_, idx) => {
      const target = idx % 2 === 0 ? "art_A" : "art_B";
      const expectedDigest = target === "art_A" ? treeDigestA : treeDigestB;
      const expectedSignature = target === "art_A" ? "ARTIFACT_A_ALPHA" : "ARTIFACT_B_BETA";
      const expectedType = target === "art_A" ? "类型_A" : "类型_B";
      const unexpectedType = target === "art_A" ? "类型_B" : "类型_A";

      return callHttpEngine({
        meta_op: true,
        artifactId: target,
        pythonTreeDigest: expectedDigest,
      }).then((res) => {
        return {
          idx,
          target,
          actualSignature: res.meta.artifactSignature,
          hasExpectedType: res.meta.types.includes(expectedType),
          hasUnexpectedType: res.meta.types.includes(unexpectedType),
        };
      });
    });

    const results = await Promise.all(tasks);
    expect(results.length).toBe(20);

    for (const r of results) {
      const expectedSig = r.target === "art_A" ? "ARTIFACT_A_ALPHA" : "ARTIFACT_B_BETA";
      expect(r.actualSignature, `请求 #${r.idx} (${r.target}) 返回了错误的特征常量`).toBe(expectedSig);
      expect(r.hasExpectedType, `请求 #${r.idx} (${r.target}) 未包含预期类型`).toBe(true);
      expect(r.hasUnexpectedType, `请求 #${r.idx} (${r.target}) 泄漏了交叉制品的类型`).toBe(false);
    }
  });

  it("Fail-Closed 校验：当传递未注册的未知 artifactId 时，必须拒绝并返回错误", async () => {
    const res = await callHttpEngine({
      meta_op: true,
      artifactId: "art_non_existent_id",
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("解析规则制品失败");
  });

  it("Fail-Closed 校验：当期望的 pythonTreeDigest 与目标制品不匹配时，必须拒绝并返回错误", async () => {
    const res = await callHttpEngine({
      meta_op: true,
      artifactId: "art_A",
      pythonTreeDigest: "sha256:tampered_digest_0000000000000000000000000000000000000000",
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("pythonTreeDigest 不匹配");
  });

  it("Fail-Closed 校验：当制品目录实际文件内容被篡改时，实算核对并拒绝执行（R2）", async () => {
    const tamperedDir = path.join(tempDir, "artifacts", "art_tampered");
    for (const rel of ARTIFACT_PYTHON_FILES) {
      copyFile(path.join(artifactDirA, rel), path.join(tamperedDir, rel));
    }
    const originalDigest = computePythonTreeDigest(tamperedDir);
    expect(originalDigest).toBe(treeDigestA);

    const currentManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    currentManifest.artifacts.art_tampered = {
      ...currentManifest.artifacts.art_A,
      artifactId: "art_tampered",
      executionPath: tamperedDir,
    };
    fs.writeFileSync(manifestPath, JSON.stringify(currentManifest, null, 2), "utf8");

    // 篡改 tamperedDir 下的 sim.py 字节
    fs.appendFileSync(path.join(tamperedDir, "sim.py"), "\n# TAMPERED_BYTE_INJECTION\n", "utf8");

    // 调用执行：即使请求中带的 digest 与清单一致，实算发现磁盘文件已变，必须 Fail-Closed
    const res = await callHttpEngine({
      meta_op: true,
      artifactId: "art_tampered",
      pythonTreeDigest: treeDigestA,
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("规则制品完整性校验失败（Fail-Closed）");
    expect(res.stderr).toContain("Python 树摘要不匹配");
  });
});
