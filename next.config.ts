import type { NextConfig } from "next";

/**
 * 引擎（sim.py 等）留在仓库根目录、由 W1 的 Python 函数 import；
 * 本文件只配置 Next 应用本身，不改动引擎文件的任何行为。
 */
const nextConfig: NextConfig = {
  // 引擎是纯 Python，不需要被 Next 打包；W1 的 api/engine 走 Vercel Python 函数。
  poweredByHeader: false,
  reactStrictMode: true,
  // PGlite 是 WASM 版 Postgres，要在运行时按路径加载 `.wasm`/数据文件。
  // 被 Turbopack 打进 bundle 之后它拿不到真实文件路径（实测报
  // `The "path" argument must be of type string… Received an instance of URL`），
  // 本地开发直接 500。列为外部包，让 Node 在运行时 require 原始包。
  // 线上不装 PGlite（走 DATABASE_URL/Neon），此条只影响本地。
  serverExternalPackages: ["@electric-sql/pglite"],
};

export default nextConfig;
