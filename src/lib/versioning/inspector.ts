/**
 * T03 世界与规则版本契约及只读分析器入口（切片一）。
 *
 * 遵循《spec/T03_世界与规则版本清单及迁移预演设计_2026-10-29.md》及审阅意见：
 * - 纯只读函数，输入字节 100% 恒等不变，严禁修改入参数据；
 * - 严格校验 world 结构与非负安全整数 turn，不用 0 兜底损坏世界；
 * - 严格校验组织架构跨表外键完整性（unitId / parentPositionId / appointment / grant）；
 * - 严格核对 ABM 全部 42 项数组的形状、数据类型、标量与条目数；
 * - 严格区分：损坏 (corrupted)、缺失 (file_missing)、孤立 (orphan_file)、回合不符 (turn_mismatched)、未来版本 (unsupported_version)、资源超限 (resource_exceeded)；
 * - 来源凭据严格验签，未经可信验签上下文不轻信伪造签名；
 * - 目标制品兼容性真实计算，不硬编码已知标签；
 * - 第一切片所有改世界操作统一阻断 (BLOCKED)，executionAllowed 恒为 false。
 */

import { readOrgExt, OrgDataError, type OrgExt } from "../org/schema";
import { inspectNpzBuffer } from "./npz-reader";
import {
  type AbmMode,
  type ArtifactResolvability,
  type EngineManifest,
  type EvidenceStatus,
  type FileMap,
  type InspectorInput,
  type OrgMode,
  type PlannedAction,
  type PreflightReport,
  type PreflightVerdict,
  type ProvenanceVerifier,
  type RuleMode,
  type SaveProfile,
  type StructuralCompatibility,
  type VersionBindingRecord,
  SOCSIM_CONSTANTS,
} from "./schema";

export type { FileMap, InspectorInput, ProvenanceVerifier };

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
 * 校验组织架构跨表外键与任职引用完整性（A5 修复）。
 */
function validateOrgReferentialIntegrity(ext: OrgExt): void {
  const unitIds = new Set(ext.units.map((u) => u.id));
  const posIds = new Set(ext.positions.map((p) => p.id));
  const charIds = new Set(ext.characters.map((c) => c.id));
  const powerIds = new Set(ext.powers.map((pw) => pw.id));

  for (const pos of ext.positions) {
    if (!unitIds.has(pos.unitId)) {
      throw new OrgDataError(`岗位「${pos.id}」引用的组织 unitId「${pos.unitId}」不存在`);
    }
    if (pos.parentPositionId && !posIds.has(pos.parentPositionId)) {
      throw new OrgDataError(`岗位「${pos.id}」引用的上级岗位 parentPositionId「${pos.parentPositionId}」不存在`);
    }
  }

  for (const app of ext.appointments) {
    if (!posIds.has(app.positionId)) {
      throw new OrgDataError(`任职「${app.id}」引用的岗位 positionId「${app.positionId}」不存在`);
    }
    if (!charIds.has(app.characterId)) {
      throw new OrgDataError(`任职「${app.id}」引用的角色 characterId「${app.characterId}」不存在`);
    }
  }

  for (const grant of ext.grants) {
    if (!powerIds.has(grant.powerId)) {
      throw new OrgDataError(`职权授权「${grant.id}」引用的权力 powerId「${grant.powerId}」不存在`);
    }
    if (grant.subjectType === "character" && !charIds.has(grant.subjectId)) {
      throw new OrgDataError(`职权授权「${grant.id}」引用的角色主体「${grant.subjectId}」不存在`);
    }
    if (grant.subjectType === "position" && !posIds.has(grant.subjectId)) {
      throw new OrgDataError(`职权授权「${grant.id}」引用的岗位主体「${grant.subjectId}」不存在`);
    }
  }
}

/**
 * 纯只读分析存档多维状态与结构兼容性。
 */
export function inspectSave(input: InspectorInput): PreflightReport {
  const targetArtifactId = input.targetArtifactId ?? input.manifest?.currentArtifactId ?? "unspecified";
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

  // 校验 world 核心结构与 turn 非负安全整数（A5 修复：不拿 0 兜底损坏世界）
  let isWorldStructureValid = true;
  let turn = 0;

  const rawTurn = world["turn"];
  if (
    typeof rawTurn !== "number" ||
    !Number.isInteger(rawTurn) ||
    rawTurn < 0 ||
    !Number.isSafeInteger(rawTurn)
  ) {
    isWorldStructureValid = false;
    const msg = `world.turn 必须是非负安全整数 (实际为 ${JSON.stringify(rawTurn)})`;
    warnings.push(msg);
    unsupportedReasons.push(msg);
  } else {
    turn = rawTurn;
  }

  if (
    !("prov" in world) ||
    typeof world["prov"] !== "object" ||
    world["prov"] === null ||
    Array.isArray(world["prov"]) ||
    Object.keys(world["prov"]).length === 0
  ) {
    isWorldStructureValid = false;
    const msg = "world.json 缺少必要的核心世界省份结构 (prov) 或为空对象";
    warnings.push(msg);
    unsupportedReasons.push(msg);
  }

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

  // 2. 组织架构状态 (orgMode) 与跨表外键完整性校验（A5 修复）
  let orgMode: OrgMode = "none";
  let orgReason: string | undefined;
  if (world["org_ext"] === undefined || world["org_ext"] === null || !("org_ext" in world)) {
    orgMode = "none";
  } else {
    try {
      const ext = readOrgExt(world);
      if (ext) {
        validateOrgReferentialIntegrity(ext);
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

  // 3. 社会模拟状态 (abmMode) - 严格核对 42 项数组的 shape 与 dtype（A3 修复）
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

      // 校验 abm_state.npz 二进制与内部 42 列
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

            // 1) 校验全部 22 项户级数组 h_<col> (形状均为 (N,) 且 N === world.abm.n，dtype 严格核对)
            for (const col of SOCSIM_CONSTANTS.H_COLS) {
              const entryName = `h_${col}.npy`;
              const entry = npzRes.entries.get(entryName);
              const wantDtype = (SOCSIM_CONSTANTS.H_COLS_DTYPES as Record<string, string>)[col];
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

            // 2) 校验县级数组 c_<col> (形状 (38,)，dtype 严格核对)
            if (abmMode !== "schema_mismatch") {
              const cColsToCheck =
                abmVersion === 2
                  ? [...SOCSIM_CONSTANTS.C_COLS_V1, ...SOCSIM_CONSTANTS.C_COLS_V2_EXTRA]
                  : [...SOCSIM_CONSTANTS.C_COLS_V1];

              for (const col of cColsToCheck) {
                const entryName = `c_${col}.npy`;
                const entry = npzRes.entries.get(entryName);
                const wantDtype = (SOCSIM_CONSTANTS.C_COLS_DTYPES as Record<string, string>)[col];
                if (!entry || !entry.header) {
                  abmMode = "schema_mismatch";
                  abmReason = `缺少县级数组条目 ${entryName}`;
                  break;
                }
                if (
                  entry.header.shape.length !== 1 ||
                  entry.header.shape[0] !== SOCSIM_CONSTANTS.EXPECTED_COUNTY_COUNT
                ) {
                  abmMode = "schema_mismatch";
                  abmReason = `县级数组 ${entryName} 形状错误: [${entry.header.shape.join(",")}] != [${SOCSIM_CONSTANTS.EXPECTED_COUNTY_COUNT}]`;
                  break;
                }
                if (wantDtype && entry.header.descr !== wantDtype) {
                  abmMode = "schema_mismatch";
                  abmReason = `县级数组 ${entryName} 数据类型错误: ${entry.header.descr} != ${wantDtype}`;
                  break;
                }
              }
            }

            // 3) 校验省级/全局数组 g_<key> (形状与 dtype 逐项严格核对)
            if (abmMode !== "schema_mismatch") {
              const gSchema = SOCSIM_CONSTANTS.G_KEYS_SCHEMA;
              const gKeysToCheck =
                abmVersion === 2
                  ? (Object.keys(gSchema) as (keyof typeof gSchema)[])
                  : (SOCSIM_CONSTANTS.G_KEYS_V1 as readonly string[]);

              for (const key of gKeysToCheck) {
                const entryName = `g_${key}.npy`;
                const entry = npzRes.entries.get(entryName);
                const expected = (gSchema as Record<string, { dtype: string; shape: readonly number[] }>)[key];
                if (!entry || !entry.header) {
                  abmMode = "schema_mismatch";
                  abmReason = `缺少必需的全局/省级条目 ${entryName}`;
                  break;
                }
                if (expected) {
                  if (expected.shape.length === 0) {
                    if (
                      entry.header.shape.length > 1 ||
                      (entry.header.shape.length === 1 && entry.header.shape[0] !== 1)
                    ) {
                      abmMode = "schema_mismatch";
                      abmReason = `标量条目 ${entryName} 形状错误: [${entry.header.shape.join(",")}] 应为标量`;
                      break;
                    }
                  } else {
                    const matchShape =
                      entry.header.shape.length === expected.shape.length &&
                      entry.header.shape.every((d, i) => d === expected.shape[i]);
                    if (!matchShape) {
                      abmMode = "schema_mismatch";
                      abmReason = `条目 ${entryName} 形状错误: [${entry.header.shape.join(",")}] != [${expected.shape.join(",")}]`;
                      break;
                    }
                  }
                  if (entry.header.descr !== expected.dtype) {
                    abmMode = "schema_mismatch";
                    abmReason = `条目 ${entryName} 数据类型错误: ${entry.header.descr} != ${expected.dtype}`;
                    break;
                  }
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
                if (npzRes.gVersion !== 2 || npzRes.entries.size !== 42) {
                  abmMode = "schema_mismatch";
                  abmReason = `v2 格式必须包含恰好 42 个数组且 g_version=2 (当前条目数 ${npzRes.entries.size}, g_version=${npzRes.gVersion})`;
                } else {
                  abmMode = "active_v2";
                }
              } else if (abmVersion === SOCSIM_CONSTANTS.VERSION_LEGACY) {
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

  // 5. 来源凭据分级 (evidenceStatus) - 严谨验签与外键一致性（A1 修复）
  let evidenceStatus: EvidenceStatus = "untracked_legacy";
  const bindingBuf = toBuffer(input.files["system/version_binding.json"]);
  if (bindingBuf) {
    try {
      const binding = JSON.parse(bindingBuf.toString("utf8")) as VersionBindingRecord;
      const isFormatValid =
        binding &&
        binding.schemaVersion === "v1" &&
        typeof binding.saveId === "string" &&
        typeof binding.userId === "string" &&
        typeof binding.originKind === "string" &&
        typeof binding.boundAtSaveVersion === "number" &&
        typeof binding.boundAtTurn === "number" &&
        typeof binding.artifactId === "string" &&
        typeof binding.commitSha === "string" &&
        typeof binding.pythonTreeDigest === "string" &&
        typeof binding.tsAdapterId === "string" &&
        typeof binding.tsAdapterDigest === "string" &&
        typeof binding.configDigest === "string" &&
        typeof binding.boundStateDigest === "string" &&
        typeof binding.signature === "string" &&
        binding.signature.trim() !== "";

      if (!isFormatValid) {
        warnings.push("版本绑定记录 system/version_binding.json 字段缺失或格式非法");
        evidenceStatus = "unverified_declared";
      } else if (input.saveId && binding.saveId !== input.saveId) {
        warnings.push(`版本绑定记录 saveId 与当前存档不符 (${binding.saveId} != ${input.saveId})`);
        evidenceStatus = "unverified_declared";
      } else if (input.userId && binding.userId !== input.userId) {
        warnings.push(`版本绑定记录 userId 与当前用户不符 (${binding.userId} != ${input.userId})`);
        evidenceStatus = "unverified_declared";
      } else if (input.provenanceVerifier) {
        const isVerified = input.provenanceVerifier(binding, {
          saveId: input.saveId,
          userId: input.userId,
          worldBytes: worldBuf ?? undefined,
          npzBytes: npzBuf ?? undefined,
        });
        if (isVerified) {
          evidenceStatus = "verified_provenance";
        } else {
          warnings.push("版本绑定记录验签失败或摘要不符");
          evidenceStatus = "unverified_declared";
        }
      } else {
        // 第一切片无验签环境时保持未验证来源，不轻信伪造签名
        evidenceStatus = "unverified_declared";
      }
    } catch {
      warnings.push("版本绑定记录 system/version_binding.json 解析失败");
      evidenceStatus = "unverified_declared";
    }
  } else {
    if (input.declaredRef && input.declaredRef.trim() !== "" && input.declaredRef !== "unknown") {
      evidenceStatus = "unverified_declared";
    } else {
      evidenceStatus = "untracked_legacy";
    }
  }

  // 6. 制品可解析性 (artifactResolvability) - 移除已知标签特判（A4 修复）
  let artifactResolvability: ArtifactResolvability = "unmapped_ref";
  const manifest = input.manifest;
  const refToCheck = input.declaredRef;

  if (manifest && refToCheck && refToCheck in manifest.artifacts) {
    const art = manifest.artifacts[refToCheck]!;
    if (art.status === "active") {
      artifactResolvability = "resolvable_active";
    } else if (art.status === "readonly") {
      artifactResolvability = "resolvable_readonly";
    } else {
      artifactResolvability = "runtime_incompatible";
    }
  } else {
    artifactResolvability = "unmapped_ref";
  }

  // 7. 结构兼容性 (structuralCompatibility)
  let structuralCompatibility: StructuralCompatibility = "compatible";
  if (
    !isWorldStructureValid ||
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

  // 8. 判定结论 (verdict) 与待执行计划 (actionsRequired)（A6 修复：需改世界的转换统一返回 BLOCKED）
  let verdict: PreflightVerdict = "COMPATIBLE";

  if (structuralCompatibility === "corrupted" || structuralCompatibility === "unsupported_future") {
    verdict = "BLOCKED";
  } else if (structuralCompatibility === "needs_migration") {
    verdict = "BLOCKED";
    if (abmMode === "active_v1_legacy") {
      actionsRequired.push({
        code: "UPGRADE_ABM_V1_TO_V2",
        summary: "升级社会模拟格式至 P2 (v2，增加县商粮存量与省级统计标量)",
        risk: "medium",
        reversible: false,
      });
      warnings.push("检测到 v1 社会模拟格式（无经过验证的历史签名证据，第一切片阻断就地执行转换）");
    }
    if (abmMode === "orphan_file") {
      actionsRequired.push({
        code: "CLEANUP_ORPHAN_NPZ",
        summary: "清理未开启社会模拟时的孤立 abm_state.npz 文件",
        risk: "low",
        reversible: true,
      });
      warnings.push("存档未开启社会模拟，但存在孤立残留的 abm_state.npz 文件（第一切片阻断就地执行转换）");
    }
  } else {
    verdict = "COMPATIBLE";
  }

  // 9. 校验目标制品能力与存在性（A4 修复）
  if (input.targetArtifactId) {
    const targetId = input.targetArtifactId;
    if (!manifest || !(targetId in manifest.artifacts)) {
      artifactResolvability = "missing_artifact";
      unsupportedReasons.push(`目标制品「${targetId}」在制品清单中不存在或未提供清单`);
      verdict = "BLOCKED";
    } else {
      const targetArt = manifest.artifacts[targetId]!;
      let isTargetBlocked = false;
      if (targetArt.status === "retired") {
        unsupportedReasons.push(`目标制品「${targetId}」已停用 (retired)`);
        isTargetBlocked = true;
      }
      if (ruleMode === "bal" && !targetArt.capabilities.supportsBal) {
        unsupportedReasons.push(`目标制品「${targetId}」不支持平衡模式 (bal)`);
        isTargetBlocked = true;
      }
      if (ruleMode === "legacy" && !targetArt.capabilities.supportsLegacy) {
        unsupportedReasons.push(`目标制品「${targetId}」不支持经典模式 (legacy)`);
        isTargetBlocked = true;
      }
      if (orgMode === "valid" && !targetArt.capabilities.supportsOrgExt) {
        unsupportedReasons.push(`目标制品「${targetId}」不支持组织架构扩展 (org_ext)`);
        isTargetBlocked = true;
      }
      if (abmMode === "active_v2" && !targetArt.capabilities.supportsAbmV2) {
        unsupportedReasons.push(`目标制品「${targetId}」不支持社会模拟 v2`);
        isTargetBlocked = true;
      }
      if (abmMode === "active_v1_legacy" && !targetArt.capabilities.supportsAbmV1) {
        unsupportedReasons.push(`目标制品「${targetId}」不支持社会模拟旧版 v1`);
        isTargetBlocked = true;
      }

      if (isTargetBlocked) {
        artifactResolvability = "runtime_incompatible";
        verdict = "BLOCKED";
      } else if (targetArt.status === "active") {
        artifactResolvability = "resolvable_active";
      } else if (targetArt.status === "readonly") {
        artifactResolvability = "resolvable_readonly";
      }
    }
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
