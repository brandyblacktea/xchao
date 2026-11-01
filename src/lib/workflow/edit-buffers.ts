/**
 * 口谕草稿的未保存编辑缓冲持久化（PR65 返修）。
 *
 * 外层关闭对话会卸载 ChatDialog；只靠组件内 state 会丢未保存输入。这里把缓冲按
 * `saveId + conversationId` 写入 sessionStorage：
 * - 关闭对话/重开同一会话可恢复；
 * - 切换会话时各自保留，切回仍在；
 * - 存储只用于界面恢复，不写库、不进入消息/世界。
 */

export interface StoredEditBuffer {
  revision: number;
  title: string;
  oracleText: string;
  originalTitle: string;
  originalText: string;
  conflict: boolean;
}

export const ORAL_EDIT_BUFFERS_PREFIX = "xchao.oral-edit-buffers.v1:";

export function oralEditBuffersKey(saveId: string, conversationId: string): string {
  return `${ORAL_EDIT_BUFFERS_PREFIX}${saveId}:${conversationId}`;
}

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function safeSessionStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function isBuffer(value: unknown): value is StoredEditBuffer {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return typeof v.revision === "number"
    && typeof v.title === "string"
    && typeof v.oracleText === "string"
    && typeof v.originalTitle === "string"
    && typeof v.originalText === "string"
    && typeof v.conflict === "boolean";
}

/** 读取某会话的未保存缓冲；坏数据按空处理，不影响草稿列表。 */
export function readOralEditBuffers(
  storage: StorageLike | null,
  saveId: string,
  conversationId: string,
): Record<string, StoredEditBuffer> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(oralEditBuffersKey(saveId, conversationId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, StoredEditBuffer> = {};
    for (const [id, value] of Object.entries(parsed)) {
      if (isBuffer(value)) out[id] = value;
    }
    return out;
  } catch {
    return {};
  }
}

export function writeOralEditBuffers(
  storage: StorageLike | null,
  saveId: string,
  conversationId: string,
  buffers: Record<string, StoredEditBuffer>,
): void {
  if (!storage) return;
  try {
    const key = oralEditBuffersKey(saveId, conversationId);
    if (Object.keys(buffers).length === 0) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify(buffers));
  } catch {
    // 隐私模式/配额：持久化失败不影响当前会话。
  }
}
