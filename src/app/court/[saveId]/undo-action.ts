/**
 * 「收回成命」的共享动作（SPEC §4.3、§7.2）。
 *
 * 下旨面板里经模型/本地解析出 undo 的那条路径与朝堂首页新增的「收回成命」
 * 按钮都调用这里，不再各自复制一份 fetch；服务端仍是既有 POST /api/saves/:id/undo，
 * 不新增接口、不改执行层。
 *
 * 引擎拒办（典型是自动推进开着时空旬「天时已过」）原样把错误带回来，界面照实显示。
 */

export interface UndoRequestResult {
  ok: boolean;
  code?: number;
  error?: string;
}

/** 调既有撤销接口；force 只有管理员会被界面放出来（服务端还会再校验角色）。 */
export async function requestUndo(saveId: string, force = false): Promise<UndoRequestResult> {
  try {
    const res = await fetch(`/api/saves/${saveId}/undo`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": `undo-${saveId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      },
      body: JSON.stringify({ force }),
    });
    const body = (await res.json()) as { ok: boolean; code?: number; error?: string };
    if (!body.ok) return { ok: false, code: body.code, error: body.error ?? "撤销失败" };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface AnnalsLineLike {
  seq?: number;
  turn?: number | null;
  line: string;
  kind?: string;
  voided?: boolean;
}

/**
 * 确认框要显示的「最近一步」：起居注里**最新一条未作废**的行。
 *
 * 撤销行本身也会写进 log；已作废的行（`voided: true`）不能拿来当「最近一步」。
 * 纯函数，便于单测确认框显示的是哪一条。
 */
export function latestUndoableAnnalsItem<T extends AnnalsLineLike>(items: T[]): T | null {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    if (!item.voided) return item;
  }
  return null;
}
