/**
 * 阶段 1 纯自主验收受控初始化助手（离线技术启用 `org_ext`）。
 *
 * 边界与契约（见《实施卡：阶段1 J5-T1》第三节）：
 * 1. 只在已 `sim.py init` 且完成 `seed` 绑定的本地临时 `turn=0` 目录工作；
 * 2. 禁止触碰 `/workspace/xchao-sim/`、生产数据库或仓库根目录；
 * 3. 只调用既有纯函数 `applyEnable` 与统一投影 `projectToLegacyRoster`，
 *    按 `apply-service.ts` 形状构造 `nextWorld`，再经 `commitNoAdvance` 写盘留档；
 * 4. 若 `pending` 非空、存在重名/缺失派系、或已有 `org_ext`/`j5`/`epoch_hwm.json`，立即失败。
 * 5. 此脚本仅作离线受控技术启用，不冒充网页 PG 事务。
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { engineTransport } from "@/engine-client/client";
import { engineChildEnv } from "@/engine-client/child-env";
import { payloadToDir, type DirMap } from "@/engine-client/dir";
import { applyEnable, type DefaultRosterRow } from "@/lib/org/changes/enable";
import { commitNoAdvance } from "@/lib/org/changes/settle";
import { worldDigest } from "@/lib/org/changes/receipt";
import { projectToLegacyRoster } from "@/lib/org/projection";

interface CliArgs {
  worldDir: string;
  namespace: string;
  artifactId: string;
  pythonTreeDigest: string;
  outJson?: string;
}

interface EngineMetaSubset {
  roster?: Record<string, string>;
  rosterFacs?: Record<string, string>;
  rosterDefaults?: DefaultRosterRow[];
}

function parseCli(argv: string[]): CliArgs {
  const map = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const cur = argv[i];
    if (!cur?.startsWith("--")) {
      throw new Error(`非法参数：${cur ?? ""}`);
    }
    const val = argv[i + 1];
    if (!val || val.startsWith("--")) {
      throw new Error(`参数 ${cur} 缺少值`);
    }
    map.set(cur.slice(2), val);
    i += 1;
  }
  const worldDir = map.get("world-dir");
  const namespace = map.get("namespace");
  const artifactId = map.get("artifact-id");
  const pythonTreeDigest = map.get("python-tree-digest");
  if (!worldDir || !namespace || !artifactId || !pythonTreeDigest) {
    throw new Error(
      "用法: tsx tools/golden/pure_auto_setup.ts --world-dir <dir> --namespace <uuid> --artifact-id <id> --python-tree-digest <digest> [--out-json <path>]",
    );
  }
  return {
    worldDir: path.resolve(worldDir),
    namespace,
    artifactId,
    pythonTreeDigest,
    outJson: map.get("out-json") ? path.resolve(map.get("out-json")!) : undefined,
  };
}

function assertSafeWorldDir(worldDir: string, repoRoot: string): void {
  const resolved = path.resolve(worldDir);
  const resolvedRepo = path.resolve(repoRoot);
  if (resolved === "/workspace/xchao-sim" || resolved.startsWith("/workspace/xchao-sim/")) {
    throw new Error(`严禁操作生产工作区路径：${resolved}`);
  }
  if (resolved === resolvedRepo || resolved === "/") {
    throw new Error(`严禁在仓库根目录或系统根目录执行初始化：${resolved}`);
  }
  const worldPath = path.join(resolved, "world.json");
  if (!fs.existsSync(worldPath)) {
    throw new Error(`目标目录缺少 world.json：${worldPath}`);
  }
}

function packLocalDir(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (cur: string, relBase: string): void => {
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name.startsWith(".")) continue;
      const full = path.join(cur, ent.name);
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(full, rel);
      } else if (ent.isFile()) {
        out[rel] = fs.readFileSync(full).toString("base64");
      }
    }
  };
  walk(dir, "");
  return out;
}

function syncLocalDir(dir: string, returned: DirMap): void {
  const expected = new Set(Object.keys(returned));
  // 清理本次返回清单中已被备份轮转淘汰的旧文件（例如 backups/ 满 10 份淘汰旧件）
  const cleanExtra = (cur: string, relBase: string): void => {
    if (!fs.existsSync(cur)) return;
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      if (ent.name.startsWith(".")) continue;
      const full = path.join(cur, ent.name);
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        cleanExtra(full, rel);
      } else if (ent.isFile() && !expected.has(rel)) {
        fs.unlinkSync(full);
      }
    }
  };
  cleanExtra(dir, "");

  for (const [rel, buf] of Object.entries(returned)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, buf);
  }
}

async function fetchMetaFromArtifact(
  repoRoot: string,
  artifactId: string,
  pythonTreeDigest: string,
): Promise<EngineMetaSubset> {
  const env = engineChildEnv();
  const code = [
    "import sys, json",
    `sys.path.insert(0, ${JSON.stringify(path.join(repoRoot, "api", "engine"))})`,
    "import index as engine_index",
    "payload = json.loads(sys.stdin.read())",
    "print(json.dumps(engine_index.run(payload), ensure_ascii=False))",
  ].join("\n");

  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn(process.env.PYTHON_BIN ?? "python3", ["-c", code], {
      env,
      cwd: repoRoot,
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      err += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (codeVal) => {
      if (codeVal === 0) resolve(out);
      else reject(new Error(`meta_op 调用失败（code=${codeVal}）：${err.slice(0, 400)}`));
    });
    child.stdin.end(
      JSON.stringify({
        meta_op: true,
        artifactId,
        pythonTreeDigest,
      }),
    );
  });

  const parsed = JSON.parse(stdout) as { code: number; stderr?: string; meta?: EngineMetaSubset };
  if (parsed.code !== 0 || !parsed.meta) {
    throw new Error(`引擎返回 meta_op 错误：${parsed.stderr ?? "无元数据"}`);
  }
  return parsed.meta;
}

async function main(): Promise<void> {
  const args = parseCli(process.argv.slice(2));
  const repoRoot = process.cwd();

  if (engineTransport() !== "local" || process.env.ENGINE_BASE_URL) {
    throw new Error("离线受控初始化只允许在本地模式运行，禁止设置 ENGINE_TRANSPORT=http 或 ENGINE_BASE_URL");
  }
  assertSafeWorldDir(args.worldDir, repoRoot);

  const worldPath = path.join(args.worldDir, "world.json");
  const world = JSON.parse(fs.readFileSync(worldPath, "utf8")) as Record<string, any>;

  if (Number(world["turn"] ?? -1) !== 0) {
    throw new Error(`技术启用前须保证 turn=0（实际 turn=${String(world["turn"])}）`);
  }
  if (world["org_ext"]) {
    throw new Error("初始目录已存在 org_ext，禁止重复启用");
  }
  if (world["j5"]) {
    throw new Error("基准目录不得预置未批准的 j5 域");
  }
  if (fs.existsSync(path.join(args.worldDir, "epoch_hwm.json"))) {
    throw new Error("v1.5 未物化目录不得存在 epoch_hwm.json");
  }

  const meta = await fetchMetaFromArtifact(repoRoot, args.artifactId, args.pythonTreeDigest);
  const facets = new Map<string, string>(Object.entries(meta.rosterFacs ?? {}));
  for (const row of (world["roster"] as { name: string; fac?: string }[] | undefined) ?? []) {
    if (row.fac) facets.set(row.name, row.fac);
  }

  // 只调用既有纯函数 applyEnable 与统一 projection，保持与 apply-service.ts 同口径
  const applied = applyEnable(
    world,
    args.namespace,
    1,
    1,
    null,
    (name) => facets.get(name),
    meta.rosterDefaults,
  );
  const verifiedProj = projectToLegacyRoster(applied.ext, Number(world["turn"] ?? 0), (name) => facets.get(name));
  if (verifiedProj.pending.length > 0 || verifiedProj.roster.length === 0) {
    throw new Error(`兼容投影存在未映射人物或结果为空：${JSON.stringify(verifiedProj.pending)}`);
  }
  const seenNames = new Set<string>();
  for (const r of verifiedProj.roster) {
    if (seenNames.has(r.name)) {
      throw new Error(`兼容投影出现重复人物名：${r.name}`);
    }
    seenNames.add(r.name);
  }

  const nextWorld: Record<string, any> = {
    ...world,
    org_ext: applied.ext,
    roster: applied.roster.roster.map((r) => ({
      name: r.name,
      post: r.post,
      fac: r.fac,
      org: r.org,
      fen: r.fen,
      since: r.since,
      by: r.by,
    })),
  };

  const logLine = `- R${Number(world["turn"] ?? 0)} ${String(world["date"] ?? "")}｜验收技术启用组织扩展（${applied.ext.characters.length}人/${applied.ext.positions.length}岗）`;
  const payloadFiles = packLocalDir(args.worldDir);
  const committed = await commitNoAdvance({
    files: payloadFiles,
    world: nextWorld,
    logLine,
    artifactId: args.artifactId,
    pythonTreeDigest: args.pythonTreeDigest,
  });
  if (committed.code !== 0 || !committed.files) {
    throw new Error(`commit_no_advance 失败（code=${committed.code}）：${committed.stderr}`);
  }

  const returnedFiles = payloadToDir(committed.files);
  syncLocalDir(args.worldDir, returnedFiles);

  const postWorld = JSON.parse(fs.readFileSync(worldPath, "utf8")) as Record<string, any>;
  if (Number(postWorld["turn"] ?? -1) !== 0) {
    throw new Error(`commit_no_advance 不得推进回合（实际 turn=${String(postWorld["turn"])}）`);
  }
  if (!postWorld["org_ext"]) {
    throw new Error("提交后缺少 org_ext");
  }

  const summary = {
    ok: true,
    namespace: args.namespace,
    artifactId: args.artifactId,
    pythonTreeDigest: args.pythonTreeDigest,
    turn: Number(postWorld["turn"] ?? 0),
    orgRevision: Number((postWorld["org_ext"] as Record<string, any>)["revision"] ?? 1),
    counts: {
      units: applied.ext.units.length,
      positions: applied.ext.positions.length,
      characters: applied.ext.characters.length,
      appointments: applied.ext.appointments.length,
      projectedRoster: verifiedProj.roster.length,
      pending: verifiedProj.pending.length,
    },
    mappingRows: applied.ext.appointments
      .filter((a) => a.status === "active" && a.primary)
      .map((a) => {
        const ch = applied.ext.characters.find((c) => c.id === a.characterId);
        const pos = applied.ext.positions.find((p) => p.id === a.positionId);
        const unit = pos ? applied.ext.units.find((u) => u.id === pos.unitId) : undefined;
        return {
          characterId: a.characterId,
          engineName: ch?.engineName ?? "",
          unitId: unit?.id ?? "",
          unitName: unit?.name ?? "",
          positionId: pos?.id ?? "",
          positionName: pos?.name ?? "",
          appointmentId: a.id,
        };
      }),
    logLine: committed.logLine ?? logLine,
    preDigest: worldDigest(world),
    postDigest: worldDigest(postWorld),
  };

  if (args.outJson) {
    fs.mkdirSync(path.dirname(args.outJson), { recursive: true });
    fs.writeFileSync(args.outJson, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  }
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
