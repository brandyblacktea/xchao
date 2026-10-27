/**
 * 单用户模式的固定身份（不含任何 Next 依赖，脚本与迁移也能引用）。
 *
 * 固定 uuid 的好处：种子数据、业务查询、迁移里写死同一个 id，
 * 不会因为每次重建库而换一批外键。
 */

export const DEFAULT_USER_ID = "00000000-0000-0000-0000-000000000001";
export const DEFAULT_USER_EMAIL = "emperor@xchao.local";
export const DEFAULT_USER_NAME = "皇上";
