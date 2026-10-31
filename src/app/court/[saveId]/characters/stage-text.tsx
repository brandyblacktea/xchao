import { parseStageDirections } from "@/lib/chat/stage-directions";

/**
 * 角色发言的分段正文：台词 / 动作 / 心理活动（SPEC §4.9）。
 *
 * 单聊与会议共用这一份渲染，不复制两套：
 * - 台词：正常字（`whitespace-pre-wrap` 保留换行）；
 * - 动作：浅色小字，保留全角圆括号；
 * - 心理活动：浅色斜体 + 前置小「心」字；「显示心声」关闭时只隐藏这一段。
 *
 * 解析只是显示层：消息原文（含标记）已按原样入库，这里不改写、不重排、不执行。
 * 展示组件不读取偏好，由调用方传 `showInnerVoice`，便于两边共用同一设置。
 */
export function StageTextBody({ body, showInnerVoice }: { body: string; showInnerVoice: boolean }) {
  const segments = parseStageDirections(body);
  if (segments.length === 0) {
    return <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{body}</p>;
  }
  return (
    <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
      {segments.map((segment, index) => {
        if (segment.kind === "speech") {
          return (
            <p key={`${index}-speech`} className="whitespace-pre-wrap">{segment.text}</p>
          );
        }
        if (segment.kind === "action") {
          return (
            <p key={`${index}-action`} data-stage="action"
              className="whitespace-pre-wrap text-xs leading-5 text-[var(--color-ink-soft)] [overflow-wrap:anywhere]">
              （{segment.text}）
            </p>
          );
        }
        if (!showInnerVoice) return null;
        return (
          <p key={`${index}-inner`} data-stage="inner"
            className="whitespace-pre-wrap text-xs italic leading-5 text-[var(--color-gold)] [overflow-wrap:anywhere]">
            <span className="mr-1 not-italic" aria-hidden="true">心</span>
            〔{segment.text}〕
          </p>
        );
      })}
    </div>
  );
}
