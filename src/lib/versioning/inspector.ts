/**
 * T03 世界与规则版本只读分析器（切片一）。
 *
 * 遵循设计文档《spec/T03_世界与规则版本清单及迁移预演设计_2026-10-29.md》规范：
 * 1. 纯只读分析：只接收输入字节与元数据，零副作用，零改世界，输入字节严格保全不变；
 * 2. 四维正交诊断：分别报告 ruleMode / orgMode / abmMode，以及来源证据、结构兼容与制品可解析性；
 * 3. 严格区分：损坏 (corrupted)、缺失 (file_missing)、孤立 (orphan_file)、回合不符 (turn_mismatched)、未来版本 (unsupported_version)、资源超限 (resource_exceeded)；
 * 4. 第一切片安全边界：不接生产写路径，不开放升级/恢复 API，不签发可执行升级令牌 (executionAllowed 恒为 false)，需要改世界的转换返回 BLOCKED 或 UPGRADE_REQUIRED。
 */

import { readOrgExt } from "../org/schema";
import { inspectNpzBuffer } from "./npz-reader";
import {
  type AbmMode,
  type ArtifactResolvability,
  type EngineManifest,
  type EvidenceStatus,
  type OrgMode,
  type PlannedAction,
  type PreflightReport,
  type PreflightVerdict,
  type RuleMode,
  type SaveProfile,
  type StructuralCompatibility,
  type VersionBindingRecord,
  type FileMap,
  type InspectorInput,
  SOCSIM_CONSTANTS,
} from "./schema";

export type { FileMap, InspectorInput };

const DEFAULT_TARGET_ARTIFACT = "v1.2-s0-a2f4c0c";

const H_COLS_EXPECTED_DTYPES: Record<string, string> = SOCSIM_CONSTANTS.H_COLS_DTYPES;

/**
 * 将输入文件统一转换为 Buffer（不修改原对象）。
 */
function toBuffer(val: Buffer | Uint8Array | string | undefined): Buffer | null {
  if (val === undefined || val === null) return null;
  if (Buffer.isBuffer(val)) return val;
  if (typeof val === "string") return Buffer.from(val, "utf8");
  return Buffer.from(val);
}

/**
 * 纯只读分析存档多维状态与结构兼容性。
 */
export function inspectSave(input: InspectorInput): PreflightReport {
  const targetArtifactId = input.targetArtifactId ?? DEFAULT_TARGET_ARTIFACT;
  const warnings: string[] = [];
  const unsupportedReasons: string[] = [];
  const actionsRequired: PlannedAction[] = [];

  const worldBuf = toBuffer(input.files["world.json"]);
  let world: Record<string, unknown> | null = null;

  if (!worldBuf) {
    unsupportedReasons.push("缺少核心存档文件 world.json");
    return {
      preflightVersion: "v1",
      evaluatedAt: new Date().toISOString(),
      saveId: input.saveId,
      profile: {
        ruleMode: "invalid",
        orgMode: "corrupted",
        abmMode: "corrupted",
        declaredRef: input.declaredRef ?? null,
        evidenceStatus: "untracked_legacy",
        structuralCompatibility: "corrupted",
        artifactResolvability: "unmapped_ref",
        turn: 0,
        warnings: ["缺少核心存档文件 world.json"],
      },
      targetArtifactId,
      verdict: "BLOCKED",
      actionsRequired: [],
      unsupportedReasons,
      executionAllowed: false,
    };
  }

  try {
    world = JSON.parse(worldBuf.toString("utf8")) as Record<string, unknown>;
    if (typeof world !== "object" || world === null || Array.isArray(world)) {
      throw new Error("world.json 根结构必须为对象");
    }
  } catch (err) {
    unsupportedReasons.push(`world.json JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`);
    return {
      preflightVersion: "v1",
      evaluatedAt: new Date().toISOString(),
      saveId: input.saveId,
      profile: {
        ruleMode: "invalid",
        orgMode: "corrupted",
        abmMode: "corrupted",
        declaredRef: input.declaredRef ?? null,
        evidenceStatus: "untracked_legacy",
        structuralCompatibility: "corrupted",
        artifactResolvability: "unmapped_ref",
        turn: 0,
        warnings: unsupportedReasons,
      },
      targetArtifactId,
      verdict: "BLOCKED",
      actionsRequired: [],
      unsupportedReasons,
      executionAllowed: false,
    };
  }

  const turn = typeof world["turn"] === "number" && Number.isInteger(world["turn"]) ? world["turn"] : 0;

  // 1. 规则模式 (ruleMode)
  let ruleMode: RuleMode = "invalid";
  if (world["bal"] === 1) {
    ruleMode = "bal";
  } else if (world["bal"] === 0 || !("bal" in world) || world["bal"] === undefined) {
    ruleMode = "legacy";
  } else {
    ruleMode = "invalid";
    unsupportedReasons.push(`非法的 bal 规则模式标识 (${JSON.stringify(world["bal"])})`);
  }

  // 2. 组织架构状态 (orgMode)
  let orgMode: OrgMode = "none";
  let orgReason: string | undefined;
  if (world["org_ext"] === undefined || world["org_ext"] === null || !("org_ext" in world)) {
    orgMode = "none";
  } else {
    try {
      const ext = readOrgExt(world);
      if (ext) {
        orgMode = "valid";
      } else {
        orgMode = "none";
      }
    } catch (err) {
      orgMode = "corrupted";
      orgReason = err instanceof Error ? err.message : String(err);
      warnings.push(`组织扩展 org_ext 结构损坏: ${orgReason}`);
      unsupportedReasons.push(`组织扩展 org_ext 结构损坏: ${orgReason}`);
    }
  }

  // 3. 社会模拟状态 (abmMode)
  let abmMode: AbmMode = "none";
  let abmVersion: number | undefined;
  let abmN: number | undefined;
  let npzTurnVal: number | undefined;
  let abmReason: string | undefined;

  const rawAbm = world["abm"];
  const npzBuf = toBuffer(input.files["abm_state.npz"]);

  const isAbmFalsyOrMissing =
    !("abm" in world) || rawAbm === null || rawAbm === false || rawAbm === 0 || rawAbm === undefined;

  if (isAbmFalsyOrMissing) {
    if (npzBuf && npzBuf.length > 0) {
      abmMode = "orphan_file";
      abmReason = "未开启社会模拟，但存在残留的 abm_state.npz 文件";
      warnings.push("存档未开启社会模拟，但存在孤立残留的 abm_state.npz 文件");
    } else {
      abmMode = "none";
    }
  } else {
    // rawAbm 开启状态检验：必须为非空普通字典对象
    if (typeof rawAbm !== "object" || Array.isArray(rawAbm) || Object.keys(rawAbm).length === 0) {
      abmMode = "corrupted";
      abmReason = "world.abm 必须是包含必需字段的对象，检测到非对象、数字或空对象";
      warnings.push(abmReason);
      unsupportedReasons.push(abmReason);
    } else {
      const abmObj = rawAbm as Record<string, unknown>;
      const v = abmObj["v"];
      const n = abmObj["n"];
      const provs = abmObj["provs"];

      // 校验版本号 v
      if (v === SOCSIM_CONSTANTS.VERSION_CURRENT || v === SOCSIM_CONSTANTS.VERSION_LEGACY) {
        abmVersion = v;
      } else if (typeof v === "number" && Number.isInteger(v) && v > SOCSIM_CONSTANTS.VERSION_CURRENT) {
        abmMode = "unsupported_version";
        abmReason = `社会模拟版本不受支持 (v=${v} > ${SOCSIM_CONSTANTS.VERSION_CURRENT})`;
        unsupportedReasons.push(abmReason);
      } else {
        abmMode = "corrupted";
        abmReason = `社会模拟版本号非法: ${JSON.stringify(v)}`;
        warnings.push(abmReason);
        unsupportedReasons.push(abmReason);
      }

      // 校验代表户总数 n (1 <= n <= 500000)
      if (abmMode !== "corrupted") {
        if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 500000) {
          abmMode = "corrupted";
          abmReason = `代表户总数 n 非法: ${JSON.stringify(n)}`;
          warnings.push(abmReason);
          unsupportedReasons.push(abmReason);
        } else {
          abmN = n;
        }
      }

      // 校验省份 provs
      if (abmMode !== "corrupted") {
        const expectedProvs = SOCSIM_CONSTANTS.PROVINCES;
        if (
          !Array.isArray(provs) ||
          provs.length !== expectedProvs.length ||
          !provs.every((p, idx) => p === expectedProvs[idx])
        ) {
          abmMode = "corrupted";
          abmReason = `社会模拟省份定义非法: ${JSON.stringify(provs)}`;
          warnings.push(abmReason);
          unsupportedReasons.push(abmReason);
        }
      }

      // 校验可选运行期字段
      if (abmMode !== "corrupted" && abmMode !== "unsupported_version") {
        if ("pol" in abmObj && (typeof abmObj["pol"] !== "object" || abmObj["pol"] === null || Array.isArray(abmObj["pol"]))) {
          abmMode = "corrupted";
          abmReason = "abm.pol 必须为字典对象";
        } else if ("lpop" in abmObj && (!Array.isArray(abmObj["lpop"]) || abmObj["lpop"].length !== 3 || !abmObj["lpop"].every((x) => typeof x === "number"))) {
          abmMode = "corrupted";
          abmReason = "abm.lpop 必须为长度为 3 的数值数组";
        } else if ("inj" in abmObj && (typeof abmObj["inj"] !== "object" || abmObj["inj"] === null || Array.isArray(abmObj["inj"]))) {
          abmMode = "corrupted";
          abmReason = "abm.inj 必须为字典对象";
        } else if ("e02" in abmObj && typeof abmObj["e02"] !== "boolean" && abmObj["e02"] !== 0 && abmObj["e02"] !== 1) {
          abmMode = "corrupted";
          abmReason = "abm.e02 必须为布尔值或 0/1";
        } else if ("kaizhong" in abmObj && typeof abmObj["kaizhong"] !== "boolean" && abmObj["kaizhong"] !== 0 && abmObj["kaizhong"] !== 1) {
          abmMode = "corrupted";
          abmReason = "abm.kaizhong 必须为布尔值或 0/1";
        }
        if (abmMode === "corrupted") {
          warnings.push(abmReason!);
          unsupportedReasons.push(abmReason!);
        }
      }

      // 校验 abm_state.npz
      if (abmMode !== "corrupted" && abmMode !== "unsupported_version") {
        if (!npzBuf || npzBuf.length === 0) {
          abmMode = "file_missing";
          abmReason = "world.json 开启了社会模拟，但缺少必需的 abm_state.npz 文件";
          warnings.push(abmReason);
          unsupportedReasons.push(abmReason);
        } else {
          const npzRes = inspectNpzBuffer(npzBuf);
          if (npzRes.resourceExceeded) {
            abmMode = "resource_exceeded";
            abmReason = npzRes.error || "abm_state.npz 资源超出预算上限";
            warnings.push(abmReason);
            unsupportedReasons.push(abmReason);
          } else if (npzRes.corrupted || !npzRes.ok) {
            abmMode = "corrupted";
            abmReason = npzRes.error || "abm_state.npz 损坏或非合法 NPY 文件";
            warnings.push(abmReason);
            unsupportedReasons.push(abmReason);
          } else {
            npzTurnVal = npzRes.gTurn;

            // 1) 校验全部 22 项户级数组 h_<col> (形状均为 (N,) 且 N === world.abm.n)
            for (const col of SOCSIM_CONSTANTS.H_COLS) {
              const entryName = `h_${col}.npy`;
              const entry = npzRes.entries.get(entryName);
              const wantDtype = H_COLS_EXPECTED_DTYPES[col];
              if (!entry || !entry.header) {
                abmMode = "schema_mismatch";
                abmReason = `缺少必需的户级数组条目 ${entryName}`;
                break;
              }
              if (entry.header.shape.length !== 1 || entry.header.shape[0] !== abmN) {
                abmMode = "schema_mismatch";
                abmReason = `户级数组 ${entryName} 形状错误: [${entry.header.shape.join(",")}] != [${abmN}]`;
                break;
              }
              if (wantDtype && entry.header.descr !== wantDtype) {
                abmMode = "schema_mismatch";
                abmReason = `户级数组 ${entryName} 数据类型错误: ${entry.header.descr} != ${wantDtype}`;
                break;
              }
            }

            // 2) 校验县级数组 c_<col> (形状均为 (38,))
            if (abmMode !== "schema_mismatch") {
              for (const col of SOCSIM_CONSTANTS.C_COLS_V1) {
                const entryName = `c_${col}.npy`;
                const entry = npzRes.entries.get(entryName);
                if (!entry || !entry.header || entry.header.shape.length !== 1 || entry.header.shape[0] !== SOCSIM_CONSTANTS.EXPECTED_COUNTY_COUNT) {
                  abmMode = "schema_mismatch";
                  abmReason = `缺少或非法县级数组 ${entryName}`;
                  break;
                }
              }
            }

            // 3) 校验省级/全局数组 g_<key>
            if (abmMode !== "schema_mismatch") {
              for (const key of SOCSIM_CONSTANTS.G_KEYS_V1) {
                const entryName = `g_${key}.npy`;
                const entry = npzRes.entries.get(entryName);
                if (!entry || !entry.header) {
                  abmMode = "schema_mismatch";
                  abmReason = `缺少必需的全局/省级条目 ${entryName}`;
                  break;
                }
              }
            }

            // 4) 回合一致性核对 (g_turn.npy vs world.turn)
            if (abmMode !== "schema_mismatch") {
              if (npzRes.gTurn === undefined) {
                abmMode = "schema_mismatch";
                abmReason = "缺少或无法读取 g_turn.npy 标量";
              } else if (npzRes.gTurn !== turn) {
                abmMode = "turn_mismatched";
                abmReason = `ABM 状态回合与 world.json 回合不符: npz 第 ${npzRes.gTurn} 回合, world 第 ${turn} 回合`;
                warnings.push(abmReason);
                unsupportedReasons.push(abmReason);
              }
            }

            // 5) 版本与特有字段判定 (v2 vs v1)
            if (abmMode !== "schema_mismatch" && abmMode !== "turn_mismatched") {
              if (npzRes.gVersion !== undefined && npzRes.gVersion > SOCSIM_CONSTANTS.VERSION_CURRENT) {
                abmMode = "unsupported_version";
                abmReason = `npz g_version 不受支持 (${npzRes.gVersion} > ${SOCSIM_CONSTANTS.VERSION_CURRENT})`;
                unsupportedReasons.push(abmReason);
              } else if (abmVersion === SOCSIM_CONSTANTS.VERSION_CURRENT) {
                // v2 必须包含 v2 增量字段且 g_version === 2
                const hasV2C = SOCSIM_CONSTANTS.C_COLS_V2_EXTRA.every((col) => npzRes.entries.has(`c_${col}.npy`));
                const hasV2G = SOCSIM_CONSTANTS.G_KEYS_V2_EXTRA.every((key) => npzRes.entries.has(`g_${key}.npy`));
                if (npzRes.gVersion === 2 && hasV2C && hasV2G) {
                  abmMode = "active_v2";
                } else {
                  abmMode = "schema_mismatch";
                  abmReason = "world 标称 v=2 但 npz 缺少 P2 新增列或 g_version != 2";
                }
              } else if (abmVersion === SOCSIM_CONSTANTS.VERSION_LEGACY) {
                // v1 格式
                abmMode = "active_v1_legacy";
              }
            }

            if (abmMode === "schema_mismatch") {
              warnings.push(abmReason!);
              unsupportedReasons.push(abmReason!);
            }
          }
        }
      }
    }
  }

  // 4. 撤销备份链成对完整性诊断 (F05 / R2-05)
  for (const filename of Object.keys(input.files)) {
    const backupJsonMatch = filename.match(/^backups\/world-([^/]+)\.json$/);
    if (backupJsonMatch) {
      const tag = backupJsonMatch[1]!;
      const bBuf = toBuffer(input.files[filename]);
      if (bBuf) {
        try {
          const bWorld = JSON.parse(bBuf.toString("utf8")) as Record<string, unknown>;
          if (bWorld && bWorld["abm"]) {
            const pairedNpzKey = `backups/world-${tag}.npz`;
            if (!(pairedNpzKey in input.files) || !input.files[pairedNpzKey]) {
              warnings.push(
                `备份 ${filename} 开启了社会模拟，但缺少配对的 ${pairedNpzKey}（执行真实 undo 时将发生回合失配崩溃）`,
              );
            }
          }
        } catch {
          warnings.push(`备份文件 ${filename} JSON 损坏`);
        }
      }
    }
    const backupNpzMatch = filename.match(/^backups\/world-([^/]+)\.npz$/);
    if (backupNpzMatch) {
      const tag = backupNpzMatch[1]!;
      const pairedJsonKey = `backups/world-${tag}.json`;
      if (!(pairedJsonKey in input.files) || !input.files[pairedJsonKey]) {
        warnings.push(`存在孤立的备份文件 ${filename}，缺少配对的 JSON 备份`);
      }
    }
  }

  // 5. 来源凭据分级 (evidenceStatus)
  let evidenceStatus: EvidenceStatus = "untracked_legacy";
  const bindingBuf = toBuffer(input.files["system/version_binding.json"]);
  if (bindingBuf) {
    try {
      const binding = JSON.parse(bindingBuf.toString("utf8")) as VersionBindingRecord;
      if (
        binding &&
        binding.schemaVersion === "v1" &&
        binding.artifactId &&
        binding.commitSha &&
        binding.pythonTreeDigest
      ) {
        if (binding.signature && binding.signature.length > 0) {
          evidenceStatus = "verified_provenance";
        } else {
          evidenceStatus = "unverified_declared";
        }
      } else {
        evidenceStatus = "unverified_declared";
      }
    } catch {
      evidenceStatus = "unverified_declared";
    }
  } else {
    if (input.declaredRef && input.declaredRef.trim() !== "" && input.declaredRef !== "unknown") {
      evidenceStatus = "unverified_declared";
    } else {
      evidenceStatus = "untracked_legacy";
    }
  }

  // 6. 制品可解析性 (artifactResolvability)
  let artifactResolvability: ArtifactResolvability = "unmapped_ref";
  const manifest = input.manifest;
  const refToCheck = input.declaredRef;
  if (manifest && refToCheck && refToCheck in manifest.artifacts) {
    const art = manifest.artifacts[refToCheck]!;
    if (art.status === "active") {
      artifactResolvability = "resolvable_active";
    } else {
      artifactResolvability = "resolvable_readonly";
    }
  } else if (refToCheck === DEFAULT_TARGET_ARTIFACT) {
    artifactResolvability = "resolvable_active";
  } else {
    artifactResolvability = "unmapped_ref";
  }

  // 7. 结构兼容性 (structuralCompatibility)
  let structuralCompatibility: StructuralCompatibility = "compatible";
  if (
    ruleMode === "invalid" ||
    orgMode === "corrupted" ||
    abmMode === "corrupted" ||
    abmMode === "resource_exceeded" ||
    abmMode === "turn_mismatched" ||
    abmMode === "schema_mismatch" ||
    abmMode === "file_missing"
  ) {
    structuralCompatibility = "corrupted";
  } else if (abmMode === "unsupported_version") {
    structuralCompatibility = "unsupported_future";
  } else if (abmMode === "active_v1_legacy" || abmMode === "orphan_file") {
    structuralCompatibility = "needs_migration";
  } else {
    structuralCompatibility = "compatible";
  }

  // 8. 判定结论 (verdict) 与待执行计划 (actionsRequired)
  let verdict: PreflightVerdict = "COMPATIBLE";
  if (structuralCompatibility === "corrupted" || structuralCompatibility === "unsupported_future") {
    verdict = "BLOCKED";
  } else if (structuralCompatibility === "needs_migration") {
    verdict = "UPGRADE_REQUIRED";
    if (abmMode === "active_v1_legacy") {
      actionsRequired.push({
        code: "UPGRADE_ABM_V1_TO_V2",
        summary: "升级社会模拟格式至 P2 (v2，增加县商粮存量与省级统计标量)",
        risk: "medium",
        reversible: false,
      });
    }
    if (abmMode === "orphan_file") {
      actionsRequired.push({
        code: "CLEANUP_ORPHAN_NPZ",
        summary: "清理未开启社会模拟时的孤立 abm_state.npz 文件",
        risk: "low",
        reversible: true,
      });
    }
  } else {
    verdict = "COMPATIBLE";
  }

  const profile: SaveProfile = {
    ruleMode,
    orgMode,
    abmMode,
    declaredRef: input.declaredRef ?? null,
    evidenceStatus,
    structuralCompatibility,
    artifactResolvability,
    turn,
    warnings,
    abmDetails: {
      version: abmVersion,
      n: abmN,
      npzTurn: npzTurnVal,
      reason: abmReason,
    },
    orgDetails: orgReason ? { reason: orgReason } : undefined,
  };

  return {
    preflightVersion: "v1",
    evaluatedAt: new Date().toISOString(),
    saveId: input.saveId,
    profile,
    targetArtifactId,
    verdict,
    actionsRequired,
    unsupportedReasons,
    executionAllowed: false,
  };
}
