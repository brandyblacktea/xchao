import type { NextConfig } from "next";

/**
 * 引擎（sim.py 等）留在仓库根目录、由 W1 的 Python 函数 import；
 * 本文件只配置 Next 应用本身，不改动引擎文件的任何行为。
 */
const nextConfig: NextConfig = {
  // 引擎是纯 Python，不需要被 Next 打包；W1 的 api/engine 走 Vercel Python 函数。
  poweredByHeader: false,
  reactStrictMode: true,
};

export default nextConfig;
