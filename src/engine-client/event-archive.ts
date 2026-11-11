/** 因果日志归档：入库，但不送引擎（设计卡阶段 0 §2.5）。 */
export function isEventArchivePath(path: string): boolean {
  return path.startsWith("events/arch-");
}
