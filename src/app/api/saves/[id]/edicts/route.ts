import { getDb } from "@/db";
import { loadDir } from "@/engine-client/dir";
import { actArgv, type Action } from "@/engine-client/act";
import { getSave } from "@/engine-client/saves";
import { IdempotencyPending, runInSave, withIdempotency } from "@/engine-client/run";
import { apiUser, fail, idempotencyKey, ok } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/saves/:id/edicts：下旨（推进一旬）。
 *
 * W1 只吃**结构化动作**（`action` / `plan`）——把自然语言解析成动作是 W3 的文本层。
 * 结算与解析解耦（SPEC §5.10）：这里先提交引擎结果，旬报/回奏在 W3 之后另起。
 */

type Body = {
  text?: string;
  action?: Action;
  plan?: Record<string, unknown>;
};

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await apiUser();
  if ("response" in auth) return auth.response;

  const { id } = await params;
  const row = await getSave(auth.user.id, id);
  if (!row) return fail(1, "存档不存在", 404);

  const key = idempotencyKey(request);
  if (!key) return fail(2, "写接口必须带 Idempotency-Key", 400);

  let body: Body;
  try {
    body = (await request.json()) as Body;
  } catch {
    return fail(2, "请求体不是合法 JSON", 400);
  }

  let argv: string[];
  try {
    if (body.action) argv = actArgv(body.action);
    else if (body.plan) argv = ["open", "--plan", JSON.stringify(body.plan), ...(body.text ? ["--text"] : [])];
    else return fail(2, "缺少 action（W1 只收结构化动作；自然语言解析在 W3）", 400);
  } catch (err) {
    return fail(2, err instanceof Error ? err.message : String(err), 400);
  }

  try {
    const { replayed, value } = await withIdempotency(key, auth.user.id, async () => {
      const out = await runInSave({ saveId: id, argv, kind: "act" });
      const logLine = out.persisted ? await lastLogLine(id) : null;
      return {
        code: out.code,
        res: parseSettlement(out.stdout),
        stdout: out.stdout,
        stderr: out.stderr,
        logLine,
        version: out.version,
        persisted: out.persisted,
        ms: out.ms,
        dirtyOnError: out.dirtyOnError ?? false,
      };
    });

    const payload = { ...value, replayed };
    if (value.code === 0 || value.code === 5) return ok(payload, value.code);
    return fail(value.code, firstLine(value.stderr || value.stdout), 200);
  } catch (err) {
    if (err instanceof IdempotencyPending) return fail(3, err.message, 409);
    if (err instanceof Error && err.name === "VersionConflict") return fail(3, err.message, 409);
    return fail(1, err instanceof Error ? err.message : String(err));
  }
}

function parseSettlement(stdout: string): unknown {
  const text = stdout.trim();
  if (!text.startsWith("{")) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

/** 起居注最后一行（引擎刚追加的那条），给界面直接显示。 */
async function lastLogLine(saveId: string): Promise<string | null> {
  const dir = await loadDir(getDb(), saveId);
  const log = dir["log.md"]?.toString("utf8");
  if (!log) return null;
  const lines = log.split("\n").filter((l) => l.trim().length > 0);
  return lines.at(-1) ?? null;
}
