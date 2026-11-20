/**
 * T03 世界与规则版本契约定义（切片一）。
 *
 * 包含四维正交模式判定、真实 ABM/NPZ 状态枚举、来源凭据状态与只读预演报告结构。
 * 遵循设计文档《spec/T03_世界与规则版本清单及迁移预演设计_2026-10-29.md》规范。
 */

export type RuleMode = "bal" | "legacy" | "invalid";

export type OrgMode = "none" | "valid" | "corrupted";

export type AbmMode =
  | "none"
  | "active_v2"
  | "active_v1_legacy"
  | "file_missing"
  | "orphan_file"
  | "turn_mismatched"
  | "schema_mismatch"
  | "unsupported_version"
  | "corrupted"
  | "resource_exceeded";

export type EvidenceStatus =
  | "verified_provenance"
  | "unverified_declared"
  | "untracked_legacy";

export type StructuralCompatibility =
  | "compatible"
  | "needs_migration"
  | "corrupted"
  | "unsupported_future";

export type ArtifactResolvability =
  | "resolvable_active"
  | "resolvable_readonly"
  | "missing_artifact"
  | "runtime_incompatible"
  | "unmapped_ref";

/**
 * 存档多维状态诊断特征（正交分离，不把凭证与结构混为一谈）。
 */
export interface SaveProfile {
  /** 规则平衡模式：bal (P4) / legacy (经典) / invalid (非法) */
  ruleMode: RuleMode;
  /** 组织扩展状态：none (旧名册) / valid (结构完好 org_ext) / corrupted (损坏) */
  orgMode: OrgMode;
  /** 社会模拟状态：精确对应 socsim.py 真实结构与 npz 二进制 */
  abmMode: AbmMode;
  /** 存档记录的原始标称规则字符串 */
  declaredRef: string | null;
  /** 来源凭据分级：已验证绑定 / 未验证标称 / 无跟踪历史 */
  evidenceStatus: EvidenceStatus;
  /** 相对目标制品的结构兼容性结论 */
  structuralCompatibility: StructuralCompatibility;
  /** 标称版本在当前清单中的可解析性 */
  artifactResolvability: ArtifactResolvability;
  /** 当前宏观回合数 */
  turn: number;
  /** 诊断与警告信息 */
  warnings: string[];
  /** 详细社会模拟诊断（可选） */
  abmDetails?: {
    version?: number;
    n?: number;
    npzTurn?: number;
    reason?: string;
  };
  /** 详细组织架构诊断（可选） */
  orgDetails?: {
    reason?: string;
  };
}

export type PreflightVerdict = "COMPATIBLE" | "UPGRADE_REQUIRED" | "BLOCKED";

export interface PlannedAction {
  code: string;
  summary: string;
  risk: "low" | "medium" | "high";
  reversible: boolean;
}

/**
 * 只读预演诊断报告。
 * 注意：切片一中不签发可执行升级令牌（executionAllowed 恒为 false）。
 */
export interface PreflightReport {
  preflightVersion: "v1";
  evaluatedAt: string;
  saveId?: string;
  profile: SaveProfile;
  targetArtifactId: string;
  verdict: PreflightVerdict;
  actionsRequired: PlannedAction[];
  unsupportedReasons: string[];
  /** 第一切片安全边界：不签发升级令牌，不开升级写接口 */
  executionAllowed: false;
}

/**
 * NPZ 读取与解压资源预算限制（防 zip-bomb 与内存失控）。
 */
export const NPZ_RESOURCE_LIMITS = {
  MAX_COMPRESSED_BYTES: 16 * 1024 * 1024, // 16 MiB
  MAX_UNCOMPRESSED_BYTES: 64 * 1024 * 1024, // 64 MiB
  MAX_MEMBER_UNCOMPRESSED_BYTES: 16 * 1024 * 1024, // 16 MiB
  MAX_ENTRY_COUNT: 64,
  MAX_NPY_HEADER_BYTES: 4096,
  MAX_ELEMENT_COUNT: 1_000_000,
} as const;

/**
 * 真实 socsim.py 数组清单常量。
 */
export const SOCSIM_CONSTANTS = {
  VERSION_CURRENT: 2,
  VERSION_LEGACY: 1,
  PROVINCES: ["北直隶", "浙江", "宣大"] as const,
  H_COLS: [
    "prov", "kind", "kou", "ding", "li", "jia",
    "home", "county", "landlord", "land_reg", "land_real",
    "till", "grain", "silver", "debt", "creditor",
    "arrear", "anger", "hung", "exempt", "status", "wt",
  ] as const,
  H_COLS_DTYPES: {
    prov: "|i1",
    kind: "|i1",
    kou: "|i1",
    ding: "|i1",
    li: "<i2",
    jia: "|i1",
    home: "<i2",
    county: "<i2",
    landlord: "<i4",
    land_reg: "<f4",
    land_real: "<f4",
    till: "<f4",
    grain: "<f4",
    silver: "<f4",
    debt: "<f4",
    creditor: "<i4",
    arrear: "<f4",
    anger: "<f4",
    hung: "<f4",
    exempt: "<f4",
    status: "|i1",
    wt: "<f4",
  } as const,
  C_COLS_V1: ["cprov", "yield", "price", "disaster"] as const,
  C_COLS_V2_EXTRA: ["mstock", "inbound", "msilver"] as const,
  C_COLS_DTYPES: {
    cprov: "|i1",
    yield: "<f4",
    price: "<f4",
    disaster: "<f4",
    mstock: "<f8",
    inbound: "<f8",
    msilver: "<f8",
  } as const,
  G_KEYS_V1: [
    "due_hist", "paid_hist", "min_prev", "base_coef",
    "c0", "tax_rate", "turn",
  ] as const,
  G_KEYS_V2_EXTRA: [
    "stats", "version", "tun_stock", "pop_prev", "reg0", "out_acc",
  ] as const,
  G_KEYS_SCHEMA: {
    base_coef: { dtype: "<f8", shape: [3] },
    c0: { dtype: "<f8", shape: [3] },
    min_prev: { dtype: "<f8", shape: [3] },
    tax_rate: { dtype: "<f8", shape: [3] },
    due_hist: { dtype: "<f8", shape: [3, 36] },
    paid_hist: { dtype: "<f8", shape: [3, 36] },
    stats: { dtype: "<f8", shape: [3, 6] },
    turn: { dtype: "<i8", shape: [] },
    version: { dtype: "<i8", shape: [] },
    tun_stock: { dtype: "<f8", shape: [] },
    reg0: { dtype: "<f8", shape: [3] },
    out_acc: { dtype: "<f8", shape: [3] },
    pop_prev: { dtype: "<f8", shape: [3] },
  } as const,
  EXPECTED_COUNTY_COUNT: 38, // 15 + 15 + 8
} as const;

/**
 * 规则制品清单定义 (engine_manifest.json 结构)。
 */
export interface EngineManifestArtifact {
  artifactId: string;
  commitSha: string;
  executionPath: string;
  compatibleFrom?: string[];
  pythonFiles: Record<string, string>;
  pythonTreeDigest: string;
  tsAdapter: {
    id: string;
    digest: string;
  };
  configDigest: string;
  dataFormatVersions: {
    worldSchema: number;
    orgExtSchema: number;
    abmSchema: number;
  };
  rngSpec?: {
    macro: string;
    socsim: string;
  };
  runtimePin?: {
    production: { python: string; numpy: string };
    compatibleDiagnosticRange: { pythonPrefix: string; numpyPrefix: string };
  };
  capabilities: {
    supportsBal: boolean;
    supportsLegacy: boolean;
    supportsOrgExt: boolean;
    supportsAbmV2: boolean;
    supportsAbmV1: boolean;
  };
  status: "active" | "readonly" | "retired";
}

export interface EngineManifest {
  schemaVersion: "v1";
  currentArtifactId: string;
  /** 服务端新建存档显式绑定的制品；没有时新建流程必须拒绝而非猜测。 */
  newSaveArtifactId?: string;
  artifacts: Record<string, EngineManifestArtifact>;
}

/**
 * 来源凭据可信验证上下文。
 */
export interface ProvenanceVerifierContext {
  saveId?: string;
  userId?: string;
  worldBytes?: Buffer | Uint8Array;
  npzBytes?: Buffer | Uint8Array;
}

/**
 * 来源凭据可信验证函数签名。由具备服务端私钥或安全边界的调用方提供。
 */
export type ProvenanceVerifier = (
  binding: VersionBindingRecord,
  ctx: ProvenanceVerifierContext,
) => boolean;

/**
 * 存档文件只读映射字典（支持 UTF-8 文本或二进制 Buffer / Uint8Array）。
 */
export type FileMap = Record<string, string | Buffer | Uint8Array>;

/**
 * 只读分析器入参。
 */
export interface InspectorInput {
  saveId?: string;
  userId?: string;
  declaredRef?: string | null;
  files: FileMap;
  targetArtifactId?: string;
  manifest?: EngineManifest;
  provenanceVerifier?: ProvenanceVerifier;
}

/**
 * 可信版本绑定记录结构 (system/version_binding.json)。
 */
export interface VersionBindingRecord {
  schemaVersion: "v1";
  saveId: string;
  userId: string;
  originKind: "system_init" | "explicit_upgrade";
  boundAtSaveVersion: number;
  boundAtTurn: number;
  priorDeclaredRef: string | null;
  artifactId: string;
  commitSha: string;
  pythonTreeDigest: string;
  tsAdapterId: string;
  tsAdapterDigest: string;
  configDigest: string;
  boundStateDigest: string;
  dataFormatVersions?: {
    worldSchema: number;
    orgExtSchema: number;
    abmSchema: number;
  };
  rngSpec?: {
    macro: string;
    socsim: string;
  };
  signature?: string;
}
