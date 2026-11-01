/**
 * 口谕草稿的未保存编辑缓冲持久化（PR65 返修）。
 *
 * 外层关闭对话会卸载 ChatDialog；只靠组件内 state 会丢未保存输入。策略：
 * - 优先写入 sessionStorage（按 saveId+conversationId 隔离），关闭/切会话后可恢复；
 * - sessionStorage 不可用、读取抛错或 setItem 抛 QuotaExceededError 时，**同时保留在
 *   模块级内存 Map**（同一页面内的关闭/切会话仍可恢复），并返回明确的持久化状态；
 *   界面据此提示「仅当前页面内存，刷新会丢」，不谎称已保存；
 * - 只用于界面恢复，不写库、不进入消息/世界。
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

/** 模块级内存兜底：key 与 sessionStorage 相同，按 saveId+conversationId 隔离。 */
const memoryBuffers = new Map<string, Record<string, StoredEditBuffer>>();
/** 有内存兜底、但尚未成功写入 sessionStorage 的会话；用于全局 beforeunload 保护。 */
const unpersistedKeys = new Set<string>();
let unloadGuardInstalled = false;

function installUnloadGuard(): void {
  if (unloadGuardInstalled || typeof window === "undefined") return;
  unloadGuardInstalled = true;
  window.addEventListener("beforeunload", (event) => {
    if (unpersistedKeys.size === 0) return;
    event.preventDefault();
    event.returnValue = "";
  });
}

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

function parseBuffers(raw: string | null): Record<string, StoredEditBuffer> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const out: Record<string, StoredEditBuffer> = {};
    for (const [id, value] of Object.entries(parsed)) {
      if (isBuffer(value)) out[id] = value;
    }
    return out;
  } catch {
    return null;
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.name === "QuotaExceededError" ? "浏览器存储空间不足" : error.message;
  return String(error);
}

export interface BufferLoadResult {
  buffers: Record<string, StoredEditBuffer>;
  /** sessionStorage 是否真的可用并成功写入；false 时必须提示用户。 */
  persistent: boolean;
  error: string | null;
}

export interface BufferSaveResult {
  persistent: boolean;
  error: string | null;
}

/**
 * 读取某会话的未保存缓冲。
 *
 * 内存里有（本页面写过）就以内存为准，并尝试把它同步回 sessionStorage；内存没有
 * 再读 sessionStorage（页面重载后恢复）。读失败/不可用时返回内存兜底 + persistent=false。
 */
export function loadOralEditBuffers(
  storage: StorageLike | null,
  saveId: string,
  conversationId: string,
): BufferLoadResult {
  const key = oralEditBuffersKey(saveId, conversationId);
  const memory = memoryBuffers.get(key);

  if (memory) {
    if (!storage) {
      return { buffers: memory, persistent: false, error: "浏览器存储不可用，未保存修改仅保留在当前页面内存中，刷新会丢失。" };
    }
    try {
      storage.setItem(key, JSON.stringify(memory));
      unpersistedKeys.delete(key);
      return { buffers: memory, persistent: true, error: null };
    } catch (error) {
      unpersistedKeys.add(key);
      installUnloadGuard();
      return {
        buffers: memory,
        persistent: false,
        error: `浏览器存储写入失败（${errorText(error)}），未保存修改仅保留在当前页面内存中，刷新会丢失。`,
      };
    }
  }

  if (!storage) {
    return { buffers: {}, persistent: false, error: "浏览器存储不可用，未保存修改仅保留在当前页面内存中，刷新会丢失。" };
  }
  try {
    return { buffers: parseBuffers(storage.getItem(key)) ?? {}, persistent: true, error: null };
  } catch (error) {
    return {
      buffers: {},
      persistent: false,
      error: `无法读取浏览器存储（${errorText(error)}），未保存修改仅保留在当前页面内存中，刷新会丢失。`,
    };
  }
}

/**
 * 写入某会话的未保存缓冲（同时写内存兜底）。
 * 返回是否真的持久化成功；失败时调用方必须提示用户，不能宣称关闭重开不丢。
 */
export function saveOralEditBuffers(
  storage: StorageLike | null,
  saveId: string,
  conversationId: string,
  buffers: Record<string, StoredEditBuffer>,
): BufferSaveResult {
  const key = oralEditBuffersKey(saveId, conversationId);
  if (Object.keys(buffers).length === 0) {
    memoryBuffers.delete(key);
    unpersistedKeys.delete(key);
  } else {
    memoryBuffers.set(key, buffers);
  }

  if (!storage) {
    return { persistent: false, error: "浏览器存储不可用，未保存修改仅保留在当前页面内存中，刷新会丢失。" };
  }
  try {
    if (Object.keys(buffers).length === 0) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify(buffers));
    unpersistedKeys.delete(key);
    return { persistent: true, error: null };
  } catch (error) {
    unpersistedKeys.add(key);
    installUnloadGuard();
    return {
      persistent: false,
      error: `浏览器存储写入失败（${errorText(error)}），未保存修改仅保留在当前页面内存中，刷新会丢失。`,
    };
  }
}

/** 仅测试用：清空内存兜底，避免跨用例串数据。 */
export function clearOralEditBufferMemory(): void {
  memoryBuffers.clear();
  unpersistedKeys.clear();
}
