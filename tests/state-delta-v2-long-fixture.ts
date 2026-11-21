import { verifyAuthorizedLongFixtureStatus } from "@/engine-client/v2/local-test-adapter";

/**
 * 可配置的授权 1800 旬长档复跑入口（只读 status 服务 + 回环 HTTP + 隔离 PG15/0019 + 冻结宿主）。
 *
 * 用法示例（仅连接本机隔离测试库与已授权夹具副本）：
 *   TEST_DATABASE_URL="postgres://..." XCHAO_V2_LONG_FIXTURE_DIR="/tmp/authorized-s1" \
 *     npx tsx tests/state-delta-v2-long-fixture.ts
 * 或传参：
 *   npx tsx tests/state-delta-v2-long-fixture.ts \
 *     --fixture-dir /tmp/authorized-s1 \
 *     --database-url postgres://... \
 *     [--artifact-id v1.5-j1-aa0f6fa] \
 *     [--python /path/to/python3]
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
    console.error("缺少隔离测试库连接串：请传入 --database-url 或设置 TEST_DATABASE_URL");
    process.exit(2);
  }

  const report = await verifyAuthorizedLongFixtureStatus({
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
