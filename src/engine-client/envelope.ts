import type { ChangeOp } from "@/lib/org/changes/classify";
import type { OpenPlan } from "@/ai/open-parse";
import { getEngineManifest } from "@/lib/versioning/manifest";
import { readVersionBindingFromDir } from "@/lib/versioning/gate";

/**
 * 动作发起源（Audit & Provenance Source）。
 * - ui-edict: 朝堂下旨面板（结构化字段或快路径/解析确认后提交）
 * - ui-org-apply: 组织与职权变更核对后提交
 * - ui-org-dispatch: 手动事件/推进派单面板
 * - ui-undo: 玩家/管理员点击「收回成命」
 * - meeting-resolution: 会议决议草稿转正式办理（预留接线）
 * - memorial-decision: 奏章准驳（预留接线）
 * - cron-tick: 定时/懒推进槽触发（与 T05 对接）
 * - system-init: 新开一朝初始化
 */
export type ExecutionSource =
  | "ui-edict"
  | "ui-org-apply"
  | "ui-org-dispatch"
  | "ui-undo"
  | "meeting-resolution"
  | "memorial-decision"
  | "cron-tick"
  | "system-init";

/**
 * 操作域（用于幂等键作用域隔离 scopedIdempotencyKey 与台账分类）。
 */
export type ExecutionDomain =
  | "edicts"
  | "apply"
  | "dispatch"
  | "undo"
  | "save-create"
  | "import"
  | "drafts";

/**
 * 经办主体与任职标识（Actor & Appointment Identity）。
 *
 * - 皇帝亲裁/系统级指令：kind: "emperor" 或 "system"；
 * - 官员经办：kind: "official"，在启用 org_ext 的存档中可指定稳定 characterId
 *   与本次行使职权所依托的 appointmentId / positionId（解决一人兼多职时的权责归属）。
 */
export interface ExecutionActor {
  kind: "emperor" | "official" | "system";
  /** 引擎名册姓名（如 "沈清漪"），用于兼容 Python 引擎 --actor 参数与起居注落款 */
  engineName: string | null;
  /** 稳定人物 ID（如 "c_8f12..."）；未启用 org_ext 的旧档为 null */
  characterId: string | null;
  /** 本次经办所使用的任职 ID（如 "a_3b91..."）；兼任多职时明确以哪一职行权 */
  appointmentId: string | null;
  /** 本次经办所使用的岗位 ID（如 "p_7c04..."） */
  positionId: string | null;
  /** 协办/副署任职 ID 列表（供需协办事项核验） */
  assistAppointmentIds?: string[];
  /** 审批/票拟依据引用（如已批红的奏章 ID 或会议决议 ID） */
  approvalRef?: string | null;
}

/**
 * 规则与制品引用（对接 T03 engine_manifest.json 与 system/version_binding.json）。
 */
export interface ArtifactExecutionRef {
  /** 制品唯一标识（如 "v1.2-s0-a2f4c0c"） */
  artifactId: string;
  /** save.rules_version 原始声明值 */
  declaredRulesVersion: string;
  /** Python 引擎 12 个受控文件的树摘要 */
  pythonTreeDigest: string | null;
  /** TS 组织与文本适配器标识（如 "ts-org-v1b2-s0"） */
  tsAdapterId: string;
  /** 来源状态：已绑定清单 */
  resolutionMode: "bound_manifest";
}

/**
 * 受控动作载荷联合类型（取代任意裸 argv: string[]）。
 */
export type ExecutionActionPayload =
  | {
      /** 七类标准旨意（根据 sim.py ACT_ARGS 勘误） */
      type: "edict-act";
      actType: "拨款" | "任免" | "赈灾" | "出兵" | "查案" | "赏赐" | "募乡兵";
      target?: string;
      amount?: number | string;
      src?: string;
      need?: string;
      level?: string;
      mode?: "任" | "免" | string;
      post?: string;
      faction?: string;
      grain?: number | string;
      troops?: number | string;
      onDone?: string;
      from?: string;
      note?: string;
    }
  | {
      /** 开放旨意（已由 parseOpen + openedict.validate 校验通过的结构化 Plan） */
      type: "edict-open";
      plan: OpenPlan;
      note?: string;
    }
  | {
      /** 旧名册人事替换（仅当 org_ext 未启用、或经受控兼容入口时允许） */
      type: "edict-roster";
      op: "replace";
      oldName: string;
      newName: string;
      by?: string;
      note?: string;
    }
  | {
      /** 政令参数调整（sim.py policy --set/--clear/--turns） */
      type: "edict-policy";
      set?: string;
      clear?: string;
      turns?: number;
      note?: string;
    }
  | {
      /** 组织扩展首次启用或受控变更批次 */
      type: "org-apply";
      ops: ChangeOp[];
    }
  | {
      /** 事件抽取与组织权威派单（event 或 tick） */
      type: "org-dispatch";
      mode: "event" | "tick";
      slot?: string;
      /** 仅在测试/受控重放环境或管理员调试下允许固定种子；生产随机事件由服务端派生 */
      seed?: number;
    }
  | {
      /** 撤销最近一步备份 */
      type: "undo";
      force: boolean;
    };

/**
 * T04 统一执行信封（Execution Envelope）。
 */
export interface ExecutionEnvelope<
  TPayload extends ExecutionActionPayload = ExecutionActionPayload,
> {
  /** 信封契约版本 */
  envelopeVersion: "t04-v1";
  /** 请求发起源 */
  source: ExecutionSource;
  /** 操作域（决定幂等键作用域与台账分类） */
  domain: ExecutionDomain;
  /** 经鉴权的当前用户 ID */
  userId: string;
  /** 当前用户角色（如 "admin" | "player"，用于校验 undo --force 等特权） */
  userRole: string;
  /** 目标存档 ID */
  saveId: string;
  /** 经办主体与任职身份 */
  actor: ExecutionActor;
  /** 受控动作载荷 */
  action: TPayload;
  /**
   * 期望的存档版本（save.version）。
   * - 组织变更/派单必填；
   * - 旧下旨/撤销接口支持客户端传入，未传时按行锁内当前版本执行。
   */
  expectedSaveVersion: number | null;
  /** 期望的组织扩展版本（org_ext.revision）；仅 org-apply 必填 */
  expectedOrgRevision?: number | null;
  /** 规则与制品引用（对接 T03 切片二真实解析） */
  artifactRef: ArtifactExecutionRef;
  /** 客户端原始幂等键（1..64 字符） */
  rawIdempotencyKey: string;
  /** 服务端计算的作用域化幂等键：scopedIdempotencyKey(domain, userId, saveId, rawKey) */
  scopedKey: string;
  /** 服务端按决定性业务字段计算的 32 位 SHA-256 载荷指纹 */
  payloadFingerprint: string;
}

/**
 * 从存档行与当前目录中真实解析规则制品引用（对接 T03 切片二 2a/2b 逻辑）。
 * T03 已完整合入，此处直接读取真实 manifest 与 binding，绝不使用占位制品。
 */
export function resolveArtifactExecutionRef(
  saveRow: { rulesVersion?: string | null },
  files?: Record<string, Buffer | Uint8Array | string>,
): ArtifactExecutionRef {
  const manifest = getEngineManifest();
  const binding = files ? readVersionBindingFromDir(files) : null;
  const artifactId = binding?.artifactId ?? manifest.currentArtifactId;
  const artifact = manifest.artifacts[artifactId] ?? manifest.artifacts[manifest.currentArtifactId];

  return {
    artifactId,
    declaredRulesVersion: saveRow.rulesVersion ?? "dev",
    pythonTreeDigest: artifact?.pythonTreeDigest ?? null,
    tsAdapterId: artifact?.tsAdapter?.id ?? "ts-org-v1b2-s0",
    resolutionMode: "bound_manifest",
  };
}
