import { isDeepStrictEqual } from "node:util";
import { readOrgExt } from "./schema";

export type OrgWritePermission = "auto_first_enable";

/** P1b-1 只读阶段：旧引擎写入不得让组织扩展与兼容字段分叉；数值结算仍可正常保存。 */
export function orgWriteBlocked(
  before: Buffer | undefined,
  after: Buffer | undefined,
  permission?: OrgWritePermission,
): boolean {
  if (!before) return false;
  const oldWorld = JSON.parse(before.toString("utf8"));
  if (oldWorld.org_ext == null) return false;
  try { readOrgExt(oldWorld); } catch { return true; }
  if (!after) return true;
  const nextWorld = JSON.parse(after.toString("utf8"));
  const facts = (world: Record<string, any>) => {
    const autoObj = world.auto ?? world.auto_saved;
    return {
      ext: world.org_ext,
      roster: world.roster,
      gone: world.roster_gone,
      posts: world.posts,
      route: autoObj?.route,
      authorityConfig: Object.fromEntries(
        Object.entries(autoObj?.cfg ?? {}).filter(([key]) =>
          ["unit_heads", "piao_posts", "nobot_posts"].includes(key) || key.startsWith("duty_")
        )
      ),
    };
  };

  const oldF = facts(oldWorld);
  const nextF = facts(nextWorld);

  // 显式传入 auto_first_enable 许可时：
  // 必须同时满足：旧世界既无 auto 也无 auto_saved、新世界有 auto、四项组织事实完全不变，才放行
  if (
    permission === "auto_first_enable" &&
    oldWorld.auto == null &&
    oldWorld.auto_saved == null &&
    nextWorld.auto != null &&
    isDeepStrictEqual(oldF.ext, nextF.ext) &&
    isDeepStrictEqual(oldF.roster, nextF.roster) &&
    isDeepStrictEqual(oldF.gone, nextF.gone) &&
    isDeepStrictEqual(oldF.posts, nextF.posts)
  ) {
    return false;
  }

  // 其余情形（关了再开、preset daily、白名单内 set 等）保持完整比较；比较事实一律读 auto ?? auto_saved
  return !isDeepStrictEqual(oldF, nextF);
}

