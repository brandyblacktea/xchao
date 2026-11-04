/**
 * T07-P2 fast 路径策略（R25：与 executor/buildExecutablePayload 对齐前关闭）。
 */

/** 主理门禁：canonical 载荷 + 端到端验证完成前，入口一律 drafter。 */
export const T07_P2_FAST_PATH_ENABLED = false;

export const FAST_PATH_DISABLED_REASON = "FAST_PATH_DISABLED_PENDING_CANONICAL_PAYLOAD" as const;
