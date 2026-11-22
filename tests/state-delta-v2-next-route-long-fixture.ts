import { verifyNextRouteFixtureStatus } from "./state-delta-v2-next-driver";

/**
 * 经由真实 Next.js 路由（POST /api/saves/:id/status + Cookie 会话）与 #188 双进程回环 HTTPS 复跑授权 1800 旬长档的独立入口。
 *
 * 用法示例：
 *   TEST_DATABASE_URL="postgres://postgres:postgres@127.0.0.1:5432/xchao_test" \
 *   XCHAO_V2_LONG_FIXTURE_DIR="/path/to/authorized-s1" \
 *     npx tsx tests/state-delta-v2-next-route-long-fixture.ts
 */
function parseArgs(argv: readonly string[]): {
  fixtureDir?: string;
  databaseUrl?: string;
  artifactId?: string;
  pythonBin?: string;
} {
  const out: {
    fixtureDir?: string;
    databaseUrl?: string;
    artifactId?: string;
    pythonBin?: string;
  } = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--fixture-dir" && next) {
      out.fixtureDir = next;
      i += 1;
    } else if (arg === "--database-url" && next) {
      out.databaseUrl = next;
      i += 1;
    } else if (arg === "--artifact-id" && next) {
      out.artifactId = next;
      i += 1;
    } else if (arg === "--python" && next) {
      out.pythonBin = next;
      i += 1;
    }
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const fixtureDir = args.fixtureDir ?? process.env.XCHAO_V2_LONG_FIXTURE_DIR;
  const databaseUrl = args.databaseUrl ?? process.env.TEST_DATABASE_URL;
  const artifactId = args.artifactId ?? process.env.XCHAO_V2_ARTIFACT_ID;
  const pythonBin = args.pythonBin ?? process.env.XCHAO_PYTHON_BIN ?? process.env.PYTHON_BIN;

  if (!fixtureDir) {
    console.error("缺少授权夹具目录：请传入 --fixture-dir 或设置 XCHAO_V2_LONG_FIXTURE_DIR");
    process.exit(2);
  }
  if (!databaseUrl) {
    console.error("缺少本机隔离测试库连接串：请传入 --database-url 或设置 TEST_DATABASE_URL");
    process.exit(2);
  }

  const report = await verifyNextRouteFixtureStatus({
    databaseUrl,
    fixtureDir,
    artifactId,
    pythonBin,
  });

  console.log(JSON.stringify(report, null, 2));
  if (!report.stdoutMatchedDirectHost || !report.businessTablesZeroWrite) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
  process.exit(1);
});
