import http from "node:http";
import { gunzipSync, gzipSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";
import { callEngine } from "@/engine-client/client";

const originalBase = process.env.ENGINE_BASE_URL;
const originalToken = process.env.ENGINE_TOKEN;

async function withServer(
  handler: (request: http.IncomingMessage, response: http.ServerResponse) => void,
  run: (url: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("本地 HTTP 服务未监听 TCP 端口");
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

function validResult() {
  return { code: 0, stdout: "已完成", stderr: "", files: { "world.json": "e30=" }, manifest: [], ms: 1 };
}

describe("引擎 V1 原始 HTTP 长响应", () => {
  afterEach(() => {
    if (originalBase === undefined) delete process.env.ENGINE_BASE_URL;
    else process.env.ENGINE_BASE_URL = originalBase;
    if (originalToken === undefined) delete process.env.ENGINE_TOKEN;
    else process.env.ENGINE_TOKEN = originalToken;
  });

  it("单次发送 gzip 鉴权请求并读取完整 gzip 与明文响应", async () => {
    let requests = 0;
    await withServer((request, response) => {
      requests += 1;
      expect(request.url).toBe("/api/engine");
      expect(request.headers.authorization).toBe("Bearer test-token");
      expect(request.headers["content-encoding"]).toBe("gzip");
      expect(request.headers["accept-encoding"]).toBe("gzip");
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const input = JSON.parse(gunzipSync(Buffer.concat(chunks)).toString("utf8"));
        expect(input.argv).toEqual(["status"]);
        const json = Buffer.from(JSON.stringify(validResult()));
        response.writeHead(200, { "content-encoding": "gzip", "content-length": gzipSync(json).length });
        response.end(gzipSync(json));
      });
    }, async (url) => {
      process.env.ENGINE_BASE_URL = url;
      process.env.ENGINE_TOKEN = "test-token";
      const gzipResult = await callEngine({ argv: ["status"], files: {} });
      expect(gzipResult.stdout).toBe("已完成");

      // 第二个本地服务响应未压缩 JSON，覆盖常见代理明文回包。
      await withServer((_request, response) => response.end(JSON.stringify(validResult())), async (plainUrl) => {
        process.env.ENGINE_BASE_URL = plainUrl;
        expect((await callEngine({ argv: ["status"], files: {} })).stdout).toBe("已完成");
      });
      await withServer((_request, response) => {
        // 某些代理解压正文后仍保留原始 Content-Encoding 响应头。
        response.writeHead(200, { "content-encoding": "gzip" });
        response.end(JSON.stringify(validResult()));
      }, async (staleHeaderUrl) => {
        process.env.ENGINE_BASE_URL = staleHeaderUrl;
        expect((await callEngine({ argv: ["status"], files: {} })).stdout).toBe("已完成");
      });
      expect(requests).toBe(1);
    });
  });

  it("保留 gzip 与明文非 2xx 状态和短诊断", async () => {
    for (const compressed of [true, false]) {
      let requests = 0;
      await withServer((_request, response) => {
        requests += 1;
        const diagnostic = Buffer.from("代理诊断文本".repeat(40));
        response.writeHead(413, compressed ? { "content-encoding": "gzip" } : {});
        response.end(compressed ? gzipSync(diagnostic) : diagnostic);
      }, async (url) => {
        process.env.ENGINE_BASE_URL = url;
        let caught: Error | undefined;
        try {
          await callEngine({ argv: ["status"], files: {} });
        } catch (error) {
          caught = error as Error;
        }
        expect(caught?.message).toMatch(/^引擎函数返回 413：/);
        expect(caught?.message.length).toBeLessThan(330);
        expect(requests).toBe(1);
      });
    }
  });

  it("不跟随重定向或重发引擎命令", async () => {
    let requests = 0;
    await withServer((request, response) => {
      requests += 1;
      expect(request.method).toBe("POST");
      response.writeHead(307, { location: "/elsewhere" });
      response.end("redirect");
    }, async (url) => {
      process.env.ENGINE_BASE_URL = url;
      await expect(callEngine({ argv: ["act"], files: {} })).rejects.toThrow("引擎函数返回 307");
      expect(requests).toBe(1);
    });
  });

  it("拒绝包含用户名或密码的引擎地址", async () => {
    process.env.ENGINE_BASE_URL = "http://user:password@127.0.0.1:12345";
    await expect(callEngine({ argv: ["status"], files: {} })).rejects.toThrow("引擎地址不得包含用户信息");
  });

  it("拒绝截断响应，读取超时可捕获且命令只发送一次", async () => {
    let requests = 0;
    await withServer((_request, response) => {
      requests += 1;
      response.writeHead(200, { "content-length": 200 });
      response.write('{"code":0');
      if (requests === 1) response.socket?.end();
    }, async (url) => {
      process.env.ENGINE_BASE_URL = url;
      await expect(callEngine({ argv: ["status"], files: {} })).rejects.toThrow(/未完整接收|请求失败/);
      expect(requests).toBe(1);
    });

    requests = 0;
    await withServer((_request, response) => {
      requests += 1;
      response.writeHead(200);
      response.write("{");
      // 不结束响应，验证覆盖正文阶段的绝对调用预算。
    }, async (url) => {
      process.env.ENGINE_BASE_URL = url;
      await expect(callEngine({ argv: ["status"], files: {}, timeout: -14 })).rejects.toMatchObject({ name: "TimeoutError" });
      expect(requests).toBe(1);
    });

    requests = 0;
    await withServer((_request, response) => {
      requests += 1;
      response.writeHead(413);
      response.write("诊断正文迟迟未结束");
      // 保持正文打开直到调用预算耗尽；已知状态必须胜过正文超时。
    }, async (url) => {
      process.env.ENGINE_BASE_URL = url;
      let caught: Error | undefined;
      try {
        await callEngine({ argv: ["status"], files: {}, timeout: -14 });
      } catch (error) {
        caught = error as Error;
      }
      expect(caught?.message).toBe("引擎函数返回 413：");
      expect(caught?.name).not.toBe("TimeoutError");
      expect(requests).toBe(1);
    });

    await withServer((_request, response) => {
      response.writeHead(413, { "content-encoding": "gzip", "content-length": 100 });
      response.write(Buffer.from([0x1f, 0x8b, 0x00]));
      response.socket?.end();
    }, async (url) => {
      process.env.ENGINE_BASE_URL = url;
      await expect(callEngine({ argv: ["status"], files: {} })).rejects.toThrow(/^引擎函数返回 413：$/);
    });
  });

  it("拒绝无法解压的 gzip 成功响应", async () => {
    await withServer((_request, response) => {
      response.writeHead(200, { "content-encoding": "gzip" });
      response.end(Buffer.from([0x1f, 0x8b, 0x00, 0x00, 0x00]));
    }, async (url) => {
      process.env.ENGINE_BASE_URL = url;
      await expect(callEngine({ argv: ["status"], files: {} })).rejects.toThrow("gzip 响应无法解压");
    });
  });
});
