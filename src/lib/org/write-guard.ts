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
  const facts = (world: Record<string, any>) => ({
    ext: world.org_ext, roster: world.roster, gone: world.roster_gone, posts: world.posts,
    route: world.auto?.route,
    authorityConfig: Object.fromEntries(Object.entries(world.auto?.cfg ?? {}).filter(([key]) =>
      ["unit_heads", "piao_posts", "nobot_posts"].includes(key) || key.startsWith("duty_"))),
  });
  return !isDeepStrictEqual(facts(oldWorld), facts(nextWorld));
}
