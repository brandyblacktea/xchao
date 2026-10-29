/**
 * 本地子进程的环境白名单（复验 B5 第 3 条 / 审计 §5.7）。
 *
 * 现状是**黑名单**：每个 `spawn` 处写 `{...process.env}` 再删六个键。删不完——
 *
 * - 玩家的模型 key 存在数据库里，但运行时也会以 `*_API_KEY` 之类的变量出现在进程环境；
 * - `ENGINE_TOKEN` 之外的 token（`*_TOKEN`）、`*_SECRET`、`*_PASSWORD` 都还在；
 * - 新加一个凭证变量时，六个删除点要同步改六次，漏一处就是静默泄漏。
 *
 * 所以改成**白名单**：只放行运行必需的项，其余一律不传。名单要短、要能说清理由。
 *
 * 保留的判据是「不给它 Python / 依赖 / 系统就起不来」：
 *
 * | 项 | 为什么必须留下 |
 * |---|---|
 * | `PATH` | 找解释器与系统命令 |
 * | `HOME` | `numpy`/`~/.local` 的查找路径；无 HOME 时部分库会报警或退化 |
 * | `LANG` / `LC_*` / `LC_ALL` | 中文输出与排序；缺了会按 C locale 处理 |
 * | `TZ` | 备份文件名与叫醒计数看本地时间（这里强制成上海） |
 * | `TMPDIR` / `TEMP` / `TMP` | `tempfile` 的落点 |
 * | `PYTHON*`（`PYTHONPATH`/`PYTHONHOME`/`PYTHON_BIN`…） | 解释器与依赖加载 |
 * | `VIRTUAL_ENV` / `CONDA_PREFIX` | 虚拟环境 |
 * | 系统代理（`HTTP(S)_PROXY`/`NO_PROXY`，**仅 URL 形式**） | 需要出网的组件；见下方说明 |
 * | 时区/区域数据库（`TZDIR`/`LOCPATH`） | 同上 |
 *
 * 明确**不传**：`DATABASE_URL*`、`APP_SECRET`、`APP_PASSWORD`、`ENGINE_TOKEN`、
 * `CRON_SECRET`、任何 `*_API_KEY`/`*_TOKEN`/`*_SECRET`/`*_PASSWORD`、
 * 以及白名单外的其它一切。
 *
 * 代理变量要单独说一句：它值是 URL，可能内嵌 `user:pass@`。这里的取法是
 * **保留变量、剥掉其中的口令段**（`http://u:p@host` → `http://***@host`），
 * 既不破坏出网，也不让子进程拿到代理口令。不带口令的代理原样传递。
 */

/** 原样传递的变量名（精确匹配）。 */
const PASSTHROUGH = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "TZ",
  "TZDIR",
  "LOCPATH",
  "VIRTUAL_ENV",
  "CONDA_PREFIX",
  "PYTHON_BIN",
  "PYTHONPATH",
  "PYTHONHOME",
  "PYTHONEXECUTABLE",
  "PYTHONUSERBASE",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
]);

/** 原样传递的前缀（`LC_ALL`/`LC_CTYPE`/`LC_TIME` 等区域设置）。 */
const PASSTHROUGH_PREFIX = ["LC_", "PYTHON"];

/**
 * 代理类变量：变量保留、口令剥掉。
 *
 * 只认这五个名字（以及小写形式）——它们的值是 URL，剥口令的规则确定；
 * 其它名字像 token 的一律不传。
 */
const PROXY_VARS = new Set([
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "all_proxy", "no_proxy",
]);

/** 无论如何都不许传给子进程的名字（白名单已排除，这里再显式挡一道，便于审阅对照）。 */
export const NEVER_PASS = [
  "DATABASE_URL",
  "DATABASE_URL_UNPOOLED",
  "APP_SECRET",
  "APP_PASSWORD",
  "ENGINE_TOKEN",
  "CRON_SECRET",
] as const;

/** 自检：SPEC §5.12 列的六项确实都在 `NEVER_PASS` 里（改名单时会被这条挡住）。 */
export function neverPassedCheck(): boolean {
  const required = ["DATABASE_URL", "DATABASE_URL_UNPOOLED", "APP_SECRET", "APP_PASSWORD", "ENGINE_TOKEN", "CRON_SECRET"];
  return required.every((k) => (NEVER_PASS as readonly string[]).includes(k));
}

/** 名字像凭证的一律不传（即使不小心被加进了白名单）。 */
const SECRET_NAME = /(API[_-]?KEY|_TOKEN$|^TOKEN$|_SECRET$|^SECRET$|PASSWORD|_PASS$|^PASS$|PRIVATE[_-]?KEY|ACCESS[_-]?KEY)/i;

/** 把代理 URL 里的口令抹掉，其它部分原样保留。 */
export function stripProxyPassword(value: string): string {
  try {
    const url = new URL(value);
    if (!url.password) return value;
    url.password = "***";
    return url.toString();
  } catch {
    // 不是合法 URL（如 `NO_PROXY=localhost,127.0.0.1`）：没有口令可剥，原样返回
    return value;
  }
}

/** 引擎要的固定值（与 `api/engine/index.py:_engine_env` 同口径，保证逐字节对拍）。 */
const PINNED: Record<string, string> = {
  // 哈希随机化会让 set 遍历次序漂移，对拍会假失败
  PYTHONHASHSEED: "0",
  // 备份文件名、叫醒计数都看本地时间；与线上一致
  TZ: "Asia/Shanghai",
  PYTHONIOENCODING: "utf-8",
  // 函数/仓库目录里别写 __pycache__
  PYTHONDONTWRITEBYTECODE: "1",
};

/**
 * 造一份只含运行必需项的子进程环境。
 *
 * @param base 源环境（默认 `process.env`）；测试里可以注入合成变量
 * @param extra 额外要传的项（调用方明确知道要传的东西，例如 `XCHAO_NOW`）
 */
export function engineChildEnv(
  base: Record<string, string | undefined> = process.env,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (SECRET_NAME.test(key)) continue;
    if ((NEVER_PASS as readonly string[]).includes(key)) continue;
    if (PROXY_VARS.has(key)) {
      out[key] = stripProxyPassword(value);
      continue;
    }
    if (PASSTHROUGH.has(key) || PASSTHROUGH_PREFIX.some((p) => key.startsWith(p))) {
      out[key] = value;
    }
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) continue;
    if (SECRET_NAME.test(key)) continue;
    if ((NEVER_PASS as readonly string[]).includes(key)) continue;
    out[key] = value;
  }
  for (const [key, value] of Object.entries(PINNED)) {
    // `extra`/`base` 里显式给了 TZ 就不覆盖（测试要模拟别的时区时有用），
    // 但 PYTHONHASHSEED 必须是 0：它决定对拍能不能逐字节一致。
    if (key === "PYTHONHASHSEED") out[key] = "0";
    else if (!(key in out)) out[key] = value;
  }
  // ProcessEnv 的索引签名要求 NODE_ENV 必填；这里显式断言成它（实际内容只含上面白名单项）
  return out as NodeJS.ProcessEnv;
}
