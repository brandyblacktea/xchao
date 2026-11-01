/**
 * 对话窗内 Esc 的关闭顺序（SPEC §4.9 第 9 条）：
 * 放大层 → 换装面板 → 口谕草稿栏 → 对话窗。纯函数，便于单测。
 */
export type ChatEscapeTarget = "zoom" | "wardrobe" | "oral" | "dialog";

export function chatEscapeTarget(
  zoomOpen: boolean,
  wardrobeOpen: boolean,
  oralOpen = false,
): ChatEscapeTarget {
  if (zoomOpen) return "zoom";
  if (wardrobeOpen) return "wardrobe";
  if (oralOpen) return "oral";
  return "dialog";
}
