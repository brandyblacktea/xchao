/** T03首轮独立诊断：只读检查指定临时底本，不连接数据库或调用模型。 */
import fs from "node:fs";
import path from "node:path";
import { inspectSave } from "../../src/lib/versioning/inspector";
import { inspectNpzBuffer } from "../../src/lib/versioning/npz-reader";

const root = process.env.T03_REVIEW_FIXTURES ?? "/tmp/xc-t03-review-fixtures/fixtures";
const extra = process.env.T03_REVIEW_EXTRA ?? "/tmp/xc-t03-review-extra";
const small = path.join(root, "pos_04_abm_v2_small_r0");
const world = fs.readFileSync(path.join(small, "world.json"));
function show(name: string, files: Record<string, Buffer | string>, rest: Record<string, unknown> = {}) {
  const result = inspectSave({ files, ...rest });
  console.log(JSON.stringify({ name, verdict: result.verdict, ...result.profile, executionAllowed: result.executionAllowed }));
}
show("伪造来源签名", {
  "world.json": world,
  "abm_state.npz": fs.readFileSync(path.join(small, "abm_state.npz")),
  "system/version_binding.json": JSON.stringify({ schemaVersion: "v1", artifactId: "forged", commitSha: "not-a-commit", pythonTreeDigest: "not-a-digest", signature: "forged" }),
}, { saveId: "different-save" });
for (const name of ["bad_c_dtype", "bad_g_shape", "empty_v2_stats", "bad_crc"]) {
  show(name, { "world.json": world, "abm_state.npz": fs.readFileSync(path.join(extra, name + ".npz")) });
}
const dup = fs.readFileSync(path.join(root, "neg_11_abm_duplicate_zip_entries", "abm_state.npz"));
show("重复ZIP条目", { "world.json": world, "abm_state.npz": dup });
const header = inspectNpzBuffer(fs.readFileSync(path.join(extra, "duplicate_header_field.npz")));
console.log(JSON.stringify({ name: "重复Header隐藏object类型", ok: header.ok, dtype: header.entries.get("g_turn.npy")?.header?.descr }));
show("缺失核心世界字段", { "world.json": "{}" });
show("非法回合退化为零", { "world.json": JSON.stringify({ turn: "invalid", bal: 1 }) });
show("不存在目标制品", { "world.json": world, "abm_state.npz": fs.readFileSync(path.join(small, "abm_state.npz")) }, { targetArtifactId: "does-not-exist" });
show("没有注册表却报可解析", { "world.json": "{\"turn\":0}" }, { declaredRef: "v1.2-s0-a2f4c0c" });
const org = JSON.parse(fs.readFileSync(path.join(root, "pos_03_bal_org_r0", "world.json"), "utf8"));
org.org_ext.positions[0].unitId = "missing-unit";
show("组织外键断裂", { "world.json": JSON.stringify(org) });

// 仅比较共同声明的字段；不把底本自验当作分析器通过。
const manifest = JSON.parse(fs.readFileSync(process.env.T03_REVIEW_MANIFEST ?? path.resolve("tools/golden/t03-fixtures/manifest.json"), "utf8"));
let same = 0;
let different = 0;
for (const [id, spec] of Object.entries(manifest.fixtures) as [string, any][]) {
  const files: Record<string, Buffer> = {};
  for (const name of ["world.json", "abm_state.npz"]) {
    const file = path.join(root, id, name);
    if (fs.existsSync(file)) files[name] = fs.readFileSync(file);
  }
  const result = inspectSave({ files });
  const delta = ["ruleMode", "orgMode", "abmMode", "structuralCompatibility", "evidenceStatus", "artifactResolvability", "verdict"].flatMap((key) => {
    const actual = key === "verdict" ? result.verdict : (result.profile as any)[key];
    return actual === spec.expectedClassification[key] ? [] : [{ key, expected: spec.expectedClassification[key], actual }];
  });
  if (delta.length) different++; else same++;
  console.log(JSON.stringify({ id, delta }));
}
console.log(JSON.stringify({ crossFixtureAgreement: same, crossFixtureDisagreement: different, total: same + different }));
