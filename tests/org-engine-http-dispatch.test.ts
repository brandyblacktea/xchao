import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

/**
 * D④ + 审计第一批 N2：
 * 所有通过共享 `postEngineJson` 调用 `/api/engine` 的模块（judge / settle / engine-events / open-parse）
 * 必须复用 #181 已验收的原始单次 HTTP/HTTPS 传输：
 * - 单次 POST + gzip 请求体，绝不跟随 3xx 重定向或重发命令（Node 22 与 Node 24 行为完全一致）；
 * - 绝对时间预算覆盖建连、响应头与完整正文，保留先收到的非 2xx 状态；
 * - 兼容 gzip 响应、明文响应与残留头明文响应，拒绝截断与坏 gzip 响应；
 * - 对真实 `api/engine/index.py` 回环服务执行已接入的纯计算操作，验证真实端到端往返。
 */

import { checkPlan, openCacheKey, openPrompt } from "@/ai/open-parse";
import { postEngineJson } from "@/engine-client/client";
import { judgeAndApply, judgeAndApplyRenmian, judgeAuthorityChange } from "@/lib/org/changes/judge";
import { commitNoAdvance, settleFormal } from "@/lib/org/changes/settle";
import { extractEvents, routeOf } from "@/lib/org/engine-events";

interface CapturedCall {
  method: string | undefined;
  url: string | undefined;
  body: Record<string, any>;
  authorization: string | undefined;
  contentEncoding: string | undefined;
  acceptEncoding: string | undefined;
}

const originalBase = process.env.ENGINE_BASE_URL;
const originalToken = process.env.ENGINE_TOKEN;

async function withServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("本地回环 HTTP 服务未监听 TCP 端口");
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

function readJsonRequest(req: http.IncomingMessage): Promise<CapturedCall> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("error", reject);
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks);
        const enc = req.headers["content-encoding"];
        const text = enc === "gzip" ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
        resolve({
          method: req.method,
          url: req.url,
          body: JSON.parse(text) as Record<string, any>,
          authorization: req.headers.authorization,
          contentEncoding: Array.isArray(enc) ? enc.join(",") : enc,
          acceptEncoding: Array.isArray(req.headers["accept-encoding"])
            ? req.headers["accept-encoding"].join(",")
            : req.headers["accept-encoding"],
        });
      } catch (err) {
        reject(err);
      }
    });
  });
}

beforeEach(() => {
  delete process.env.ENGINE_BASE_URL;
  delete process.env.ENGINE_TOKEN;
});

afterEach(() => {
  if (originalBase === undefined) delete process.env.ENGINE_BASE_URL;
  else process.env.ENGINE_BASE_URL = originalBase;
  if (originalToken === undefined) delete process.env.ENGINE_TOKEN;
  else process.env.ENGINE_TOKEN = originalToken;
});

describe("共享 postEngineJson 业务路由与 gzip 协议（真实回环 HTTP）", () => {
  it("judge / settle / engine-events / open-parse 均经 /api/engine 单次发送 gzip 请求并兼容 gzip/明文响应", async () => {
    const calls: CapturedCall[] = [];
    let nextBody: Record<string, unknown> = { code: 0 };
    let compressResponse = true;

    await withServer((req, res) => {
      void readJsonRequest(req).then((captured) => {
        calls.push(captured);
        const raw = Buffer.from(JSON.stringify(nextBody), "utf8");
        if (compressResponse) {
          const gz = gzipSync(raw);
          res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip", "content-length": gz.length });
          res.end(gz);
        } else {
          res.writeHead(200, { "content-type": "application/json", "content-length": raw.length });
          res.end(raw);
        }
      });
    }, async (baseUrl) => {
      const token = `tok-${Math.random().toString(36).slice(2)}`;
      process.env.ENGINE_BASE_URL = baseUrl;
      process.env.ENGINE_TOKEN = token;

      nextBody = { code: 0, verdict: { 结果: "成" }, world: { w: 1 }, outcome: { 结果: "成", 生效: true, 效果: [], notes: [] } };
      const applyRes = await judgeAndApply({ active: true, dang: 0 }, "piao_posts", "陆清晏", "seed-1");
      expect(applyRes.world).toEqual({ w: 1 });

      nextBody = { code: 0, verdict: { 结果: "败" } };
      const verdict = await judgeAuthorityChange({ active: true }, "unit_heads", "陆清晏");
      expect(verdict).toEqual({ 结果: "败" });

      compressResponse = false;
      nextBody = { code: 0, verdict: {}, world: { w: 2 }, outcome: { 结果: "成", 生效: true, 效果: [], notes: [] } };
      const renmianRes = await judgeAndApplyRenmian({ active: true }, "严嵩", "免", "陆清晏", "seed-2");
      expect(renmianRes.world).toEqual({ w: 2 });

      compressResponse = true;
      nextBody = { code: 0, stderr: "", world: { turn: 2 }, files: { "world.json": "x" }, res: null };
      const settleRes = await settleFormal({
        files: { "world.json": "base64" },
        kind: "authority",
        seed: "seed-3",
        actor: "陆清晏",
        field: "piao_posts",
        value: true,
      });
      expect(settleRes.world).toEqual({ turn: 2 });

      nextBody = { code: 0, stderr: "", files: { "world.json": "y" } };
      await commitNoAdvance({ files: {}, world: { active: true }, logLine: "起居注" });

      nextBody = { code: 0, events: [{ kind: "灾", text: "浙江大水", lvl: 2 }] };
      const events = await extractEvents({ turn: 3 }, { ok: true });
      expect(events).toHaveLength(1);

      nextBody = { code: 0, route: { to: "工部", cc: ["司礼监"] } };
      const route = await routeOf({ turn: 3 }, "灾");
      expect(route).toEqual({ to: "工部", cc: ["司礼监"] });

      nextBody = { code: 0, key: "0123456789abcdef", norm: "开海禁" };
      expect(await openCacheKey("朕欲开海禁")).toEqual({ key: "0123456789abcdef", norm: "开海禁" });

      nextBody = { code: 0, sys: "sys", prompt: "usr" };
      expect(await openPrompt("朕欲开海禁", { turn: 1 })).toEqual({ sys: "sys", prompt: "usr" });

      nextBody = {
        code: 0,
        ok: true,
        estimate: { cost: 0, benefit: 0, factor: 1, verdict: "可", dc: 10, dc_parts: {}, pays: [], hurt: [], repeat: 0 },
      };
      const checked = await checkPlan("朕欲开海禁", { title: "开海禁", actor: "顾惜珠", ops: [] }, { turn: 1 });
      expect(checked.verdict).toBe("可");

      expect(calls).toHaveLength(10);
      for (const c of calls) {
        expect(c.method).toBe("POST");
        expect(c.url).toBe("/api/engine");
        expect(c.contentEncoding).toBe("gzip");
        expect(c.acceptEncoding).toBe("gzip");
        expect(c.authorization).toBe(`Bearer ${token}`);
      }
      expect(calls.map((c) => c.body.org_op ?? c.body.open_op)).toEqual([
        "judge_and_apply",
        "judge",
        "judge_renmian",
        "settle",
        "commit_no_advance",
        "extract",
        "route_of",
        "cache_key",
        "prompt",
        "check",
      ]);
    });
  });

  it("兼容代理已解压正文但残留 content-encoding: gzip 头的 200 响应", async () => {
    let requests = 0;
    await withServer((_req, res) => {
      requests += 1;
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
      res.end(JSON.stringify({ code: 0, route: { to: "户部", cc: [] } }));
    }, async (baseUrl) => {
      process.env.ENGINE_BASE_URL = baseUrl;
      const route = await routeOf({ turn: 1 }, "灾");
      expect(route).toEqual({ to: "户部", cc: [] });
      expect(requests).toBe(1);
    });
  });
});

describe("N2：共享 postEngineJson 对齐 #181 单次请求、绝对预算与异常契约", () => {
  it("307/308 重定向只发一次 POST 并返回可诊断状态错误（绝不重发、无 ArrayBuffer 分离异常）", async () => {
    for (const status of [307, 308]) {
      let requests = 0;
      await withServer((req, res) => {
        requests += 1;
        expect(req.method).toBe("POST");
        res.writeHead(status, { location: "/elsewhere" });
        res.end("redirect-denied");
      }, async (baseUrl) => {
        process.env.ENGINE_BASE_URL = baseUrl;
        await expect(judgeAuthorityChange({ active: true }, "piao_posts", "陆清晏"))
          .rejects.toThrow(`判定函数返回 ${status}：redirect-denied`);
        expect(requests).toBe(1);

        requests = 0;
        await expect(extractEvents({ turn: 1 }, { ok: true }))
          .rejects.toThrow(`事件抽取返回 ${status}：redirect-denied`);
        expect(requests).toBe(1);
      });
    }
  });

  it("保留 gzip 与明文 413 状态及短诊断，且正文超时时保留先收到的 413 而非 TimeoutError", async () => {
    for (const compressed of [true, false]) {
      let requests = 0;
      await withServer((_req, res) => {
        requests += 1;
        const msg = Buffer.from("载荷超限诊断".repeat(40), "utf8");
        res.writeHead(413, compressed ? { "content-encoding": "gzip" } : {});
        res.end(compressed ? gzipSync(msg) : msg);
      }, async (baseUrl) => {
        process.env.ENGINE_BASE_URL = baseUrl;
        let caught: Error | undefined;
        try {
          await settleFormal({
            files: { "world.json": "e30=" },
            kind: "authority",
            seed: "s",
            actor: "陆清晏",
            field: "piao_posts",
            value: true,
          });
        } catch (err) {
          caught = err as Error;
        }
        expect(caught?.message).toMatch(/^结算函数返回 413：/);
        expect(caught?.message.length).toBeLessThan(330);
        expect(requests).toBe(1);
      });
    }

    // 先返回 413 响应头但正文迟迟不结束：预算耗尽后仍保留 413 状态而非 TimeoutError
    let slowRequests = 0;
    await withServer((_req, res) => {
      slowRequests += 1;
      res.writeHead(413);
      res.write("慢诊断正文");
    }, async (baseUrl) => {
      process.env.ENGINE_BASE_URL = baseUrl;
      let caught: Error | undefined;
      try {
        await postEngineJson({ org_op: "extract" }, { timeoutMs: 120, errorPrefix: "事件抽取返回" });
      } catch (err) {
        caught = err as Error;
      }
      expect(caught?.message).toBe("事件抽取返回 413：");
      expect(caught?.name).not.toBe("TimeoutError");
      expect(slowRequests).toBe(1);
    });
  });

  it("覆盖 200 正文绝对超时、截断响应、损坏 gzip 响应与含用户信息 URL 拒绝", async () => {
    // 1. URL 含用户信息拒绝
    process.env.ENGINE_BASE_URL = "http://user:pass@127.0.0.1:12345";
    await expect(postEngineJson({ org_op: "extract" })).rejects.toThrow("引擎地址不得包含用户信息");

    // 2. 200 响应正文拖延超绝对预算 → TimeoutError，且只发 1 次
    let reqCount = 0;
    await withServer((_req, res) => {
      reqCount += 1;
      res.writeHead(200);
      res.write("{");
    }, async (baseUrl) => {
      process.env.ENGINE_BASE_URL = baseUrl;
      await expect(postEngineJson({ org_op: "extract" }, { timeoutMs: 120 }))
        .rejects.toMatchObject({ name: "TimeoutError" });
      expect(reqCount).toBe(1);
    });

    // 3. 200 响应截断拒绝
    reqCount = 0;
    await withServer((_req, res) => {
      reqCount += 1;
      res.writeHead(200, { "content-length": 200 });
      res.write('{"code":0');
      res.socket?.end();
    }, async (baseUrl) => {
      process.env.ENGINE_BASE_URL = baseUrl;
      await expect(postEngineJson({ org_op: "extract" })).rejects.toThrow(/未完整接收|请求失败/);
      expect(reqCount).toBe(1);
    });

    // 4. 200 损坏 gzip 响应拒绝
    await withServer((_req, res) => {
      res.writeHead(200, { "content-encoding": "gzip" });
      res.end(Buffer.from([0x1f, 0x8b, 0x00, 0x00, 0x00]));
    }, async (baseUrl) => {
      process.env.ENGINE_BASE_URL = baseUrl;
      await expect(postEngineJson({ org_op: "extract" })).rejects.toThrow("gzip 响应无法解压");
    });
  });
});

describe("N2：真实 Python api/engine/index.py 回环服务接入纯计算操作端到端验证", () => {
  const PY = process.env.PYTHON_BIN ?? "python3";
  const ROOT = process.cwd();
  let child: ReturnType<typeof spawn> | null = null;
  let engineUrl = "";
  let engineToken = "";
  let fixtureDir = "";
  let world: Record<string, unknown> = {};
  let worldB64 = "";

  beforeAll(async () => {
    fixtureDir = mkdtempSync(path.join(tmpdir(), "xchao-n2-engine-"));
    const worldPath = path.join(fixtureDir, "world.json");
    execFileSync(PY, ["sim.py", "--world", worldPath, "init", "--force"], { cwd: ROOT });
    execFileSync(PY, ["sim.py", "--world", worldPath, "auto", "on", "--by", "顾惜珠"], { cwd: ROOT });
    const rawWorld = readFileSync(worldPath);
    world = JSON.parse(rawWorld.toString("utf8")) as Record<string, unknown>;
    worldB64 = rawWorld.toString("base64");

    engineToken = `n2-${Math.random().toString(36).slice(2)}-${Date.now()}`;
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PYTHONHASHSEED: "0",
      PYTHONIOENCODING: "utf-8",
      ENGINE_PORT: "0",
      ENGINE_TOKEN: engineToken,
    };
    delete childEnv.VERCEL;
    delete childEnv.VERCEL_ENV;

    child = spawn(PY, ["api/engine/index.py"], {
      cwd: ROOT,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr!.on("data", (d) => (stderr += d.toString("utf8")));
    engineUrl = await new Promise<string>((resolve, reject) => {
      let stdout = "";
      const timer = setTimeout(() => reject(new Error(`真实引擎服务启动超时：${stderr.slice(0, 300)}`)), 15_000);
      child!.stdout!.on("data", (d) => {
        stdout += d.toString("utf8");
        const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]!);
        }
      });
      child!.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }, 30_000);

  afterAll(async () => {
    if (child) {
      const closed = new Promise<void>((resolve) => child!.on("close", () => resolve()));
      child.kill("SIGTERM");
      await closed.catch(() => undefined);
    }
    if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("经真实 HTTP gzip 往返调通 judge / settle / extract / route_of / open_op / commit_no_advance，并拒绝错令牌 401", async () => {
    process.env.ENGINE_BASE_URL = engineUrl;
    process.env.ENGINE_TOKEN = engineToken;

    const verdict = await judgeAuthorityChange(world, "piao_posts", "沈清漪");
    expect(verdict).toBeTruthy();

    const applied = await judgeAndApply(world, "piao_posts", "沈清漪", "n2-seed");
    expect(applied.verdict).toBeTruthy();
    expect(applied.world).toBeTruthy();

    const events = await extractEvents(world, { ev: [{ 事: "江南大水", 地: "浙江" }] });
    expect(Array.isArray(events)).toBe(true);

    const route = await routeOf(world, "灾");
    expect(route).toBeTruthy();

    const cacheKey = await openCacheKey("朕欲开海禁，许浙闽通商。");
    expect(cacheKey.key).toMatch(/^[a-f0-9]{16}$/);

    const prompt = await openPrompt("朕欲开海禁，许浙闽通商。", world);
    expect(prompt.sys.length).toBeGreaterThan(20);
    expect(prompt.prompt).toContain("开海禁");

    const checked = await checkPlan(
      "朕欲拨十万两修通州仓",
      { title: "修通州仓", actor: "顾惜珠", ops: [{ op: "spend", src: "太仓", amt: 10 }] },
      world,
    );
    expect(checked.verdict).toBeTruthy();
    expect(typeof checked.cost).toBe("number");

    const settled = await settleFormal({
      files: { "world.json": worldB64, "log.md": Buffer.from("初记\n").toString("base64") },
      kind: "authority",
      seed: "n2-settle-seed",
      actor: "沈清漪",
      field: "piao_posts",
      value: true,
    });
    expect(settled.code).toBe(0);
    expect(settled.files?.["world.json"]).toBeTruthy();

    const committed = await commitNoAdvance({
      files: { "world.json": worldB64, "log.md": Buffer.from("初记\n").toString("base64") },
      world,
      logLine: "N2 真实引擎往返记",
    });
    expect(committed.code).toBe(0);
    expect(committed.files?.["world.json"]).toBeTruthy();

    // 错令牌必须返回可诊断 401
    process.env.ENGINE_TOKEN = `wrong-${Math.random().toString(36).slice(2)}`;
    await expect(routeOf(world, "灾")).rejects.toThrow("事件抽取返回 401");
  }, 30_000);
});
