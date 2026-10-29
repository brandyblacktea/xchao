import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

/**
 * F01：`api/org/*.py` 的生产 HTTP 入口必须真的能收请求。
 *
 * 只断言文件里出现 `handler` 不够——审阅复现的正是「本地 import 走 op() 很顺，
 * 线上没有函数入口」。这里起**真实 Python HTTP 服务**（只绑 127.0.0.1、端口由内核
 * 随机分配、测试结束关闭），把同一份 payload 分别走 HTTP 与子进程，逐字段比较。
 */

const PY = process.env.PYTHON_BIN ?? "python3";
const ROOT = process.cwd();
const servers: { child: ReturnType<typeof spawn>; closed: Promise<void> }[] = [];

let world: Record<string, unknown>;

beforeAll(() => {
  const dir = mkdtempSync(path.join(tmpdir(), "xchao-http-fixture-"));
  const file = path.join(dir, "world.json");
  execFileSync(PY, ["sim.py", "--world", file, "init", "--force"], { cwd: ROOT });
  world = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}, 30_000);

afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.child.kill("SIGTERM");
    await s.closed.catch(() => undefined);
  }
});

/** 起一个真实 HTTP 服务，返回随机端口。 */
async function startServer(module: "authority_change" | "dispatch", env: Record<string, string> = {}): Promise<number> {
  const code = [
    "import importlib.util,sys",
    `spec=importlib.util.spec_from_file_location(${JSON.stringify(module)}, ${JSON.stringify(`api/org/${module}.py`)})`,
    "m=importlib.util.module_from_spec(spec);sys.modules['m']=m;spec.loader.exec_module(m)",
    "from http.server import ThreadingHTTPServer",
    "s=ThreadingHTTPServer(('127.0.0.1',0),m.handler)",
    "print(s.server_address[1],flush=True)",
    "s.serve_forever()",
  ].join("\n");
  const childEnv: NodeJS.ProcessEnv = { ...process.env, PYTHONHASHSEED: "0", PYTHONIOENCODING: "utf-8", ...env };
  delete childEnv.ENGINE_TOKEN;
  delete childEnv.VERCEL;
  for (const [k, v] of Object.entries(env)) childEnv[k] = v;
  const child = spawn(PY, ["-c", code], { cwd: ROOT, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr!.on("data", (d) => (stderr += d.toString("utf8")));
  const port = await new Promise<number>((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error(`HTTP 服务没起来：${stderr.slice(0, 300)}`)), 10_000);
    child.stdout!.on("data", (d) => {
      out += d.toString("utf8");
      const m = /^(\d+)\s*$/m.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  const closed = new Promise<void>((resolve) => child.on("close", () => resolve()));
  servers.push({ child, closed });
  return port;
}

/** 同 payload 走子进程（与线上 HTTP 之外的本地路径完全一致）。 */
function runSubprocess(module: "authority_change" | "dispatch", payload: unknown): Record<string, unknown> {
  const code = [
    "import sys,json",
    `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, "api", "org"))})`,
    `import ${module} as m`,
    "print(json.dumps(m.op(json.loads(sys.stdin.read())), ensure_ascii=False))",
  ].join("\n");
  const env: NodeJS.ProcessEnv = { ...process.env, PYTHONHASHSEED: "0", PYTHONIOENCODING: "utf-8" };
  delete env.ENGINE_TOKEN;
  const out = execFileSync(PY, ["-c", code], { cwd: ROOT, env, input: JSON.stringify(payload), encoding: "utf8" });
  return JSON.parse(out) as Record<string, unknown>;
}

async function post(port: number, payload: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${port}/api/org/x`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json() };
}

describe("authority_change：真实 HTTP 与子进程同结果", () => {
  it("judge_and_apply 与 judge_renmian 逐字段一致", async () => {
    const port = await startServer("authority_change");

    const applyPayload = {
      org_op: "judge_and_apply",
      world,
      field: "piao_posts",
      actor: "沈清漪",
      seed: "F01-fixture-seed",
    };
    const httpApply = await post(port, applyPayload);
    const subApply = runSubprocess("authority_change", applyPayload);
    expect(httpApply.status).toBe(200);
    expect(httpApply.body.ok).toBe(true);
    expect(httpApply.body.verdict).toEqual(subApply.verdict);
    expect(httpApply.body.world).toEqual(subApply.world);
    expect(httpApply.body.outcome).toEqual(subApply.outcome);

    const renmianPayload = {
      org_op: "judge_renmian",
      world,
      target: "秦惊鸿",
      mode: "免",
      actor: "沈清漪",
      seed: "F01-fixture-seed-2",
    };
    const httpRenmian = await post(port, renmianPayload);
    const subRenmian = runSubprocess("authority_change", renmianPayload);
    expect(httpRenmian.body.verdict).toEqual(subRenmian.verdict);
    expect(httpRenmian.body.world).toEqual(subRenmian.world);
    expect(httpRenmian.body.outcome).toEqual(subRenmian.outcome);
  }, 20_000);

  it("没有 token 时 401，空 token 且 VERCEL 时 fail closed", async () => {
    // token 现生成，不在源码里留固定串——否则凭证扫描（scripts/check-secrets.ts）
    // 会把这份测试自己报成泄漏，久而久之大家就习惯忽略那个红灯了。
    const token = `t${Math.random().toString(36).slice(2)}`;
    const port = await startServer("authority_change", { ENGINE_TOKEN: token });
    const noAuth = await post(port, { org_op: "judge", world, field: "piao_posts", actor: "沈清漪" });
    expect(noAuth.status).toBe(401);

    const withAuth = await post(port, { org_op: "judge", world, field: "piao_posts", actor: "沈清漪" },
      { authorization: `Bearer ${token}` });
    expect(withAuth.status).toBe(200);

    // VERCEl 环境且没配 token：必须拒绝，不能放行公网可写端点
    const portVercel = await startServer("authority_change", { VERCEL: "1" });
    expect((await post(portVercel, { org_op: "judge" })).status).toBe(401);
  }, 20_000);

  it("非法 JSON 返回 400，不是 500", async () => {
    const port = await startServer("authority_change");
    const res = await fetch(`http://127.0.0.1:${port}/api/org/x`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{不是 JSON",
    });
    expect(res.status).toBe(400);
  });
});

describe("dispatch：真实 HTTP 与子进程同结果", () => {
  it("extract 与 route_of 逐字段一致", async () => {
    const port = await startServer("dispatch");
    const extractPayload = {
      org_op: "extract",
      world,
      res: { 随机事件: { 事件: "水旱蝗灾", 省: "浙江", 后果: "田亩被淹" } },
    };
    const httpExtract = await post(port, extractPayload);
    const subExtract = runSubprocess("dispatch", extractPayload);
    expect(httpExtract.status).toBe(200);
    expect(httpExtract.body.ok).toBe(true);
    expect(httpExtract.body.events).toEqual(subExtract.events);

    const routePayload = { org_op: "route_of", world, kind: "灾" };
    const httpRoute = await post(port, routePayload);
    const subRoute = runSubprocess("dispatch", routePayload);
    expect(httpRoute.body.route).toEqual(subRoute.route);
  }, 20_000);
});
