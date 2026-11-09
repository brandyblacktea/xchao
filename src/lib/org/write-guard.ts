import { isDeepStrictEqual } from "node:util";
import { readOrgExt } from "./schema";

/** P1b-1 只读阶段：旧引擎写入不得让组织扩展与兼容字段分叉；数值结算仍可正常保存。 */
export function orgWriteBlocked(before: Buffer | undefined, after: Buffer | undefined): boolean {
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

  // 若旧世界未开 auto 且无 auto_saved，新世界开启 auto 且未修改组织事实（ext/roster/gone/posts），允许开启
  if (oldWorld.auto == null && oldWorld.auto_saved == null && nextWorld.auto != null) {
    return !(
      isDeepStrictEqual(oldF.ext, nextF.ext) &&
      isDeepStrictEqual(oldF.roster, nextF.roster) &&
      isDeepStrictEqual(oldF.gone, nextF.gone) &&
      isDeepStrictEqual(oldF.posts, nextF.posts)
    );
  }

  return !isDeepStrictEqual(oldF, nextF);
}
