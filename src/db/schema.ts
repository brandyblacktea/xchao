import { sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  bigint,
  bigserial,
  boolean,
  char,
  check,
  customType,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/** Postgres `bytea`：Drizzle 没有内置类型，按官方 customType 写法补一个。 */
const bytea = customType<{ data: Buffer; notNull: false; default: false }>({
  dataType() {
    return "bytea";
  },
});

/**
 * 表结构以 `spec/schema.sql` 为准，本文件是它的 Drizzle TS 版；
 * 另外按 SPEC §5.7 补了 `provider` / `model` / `task_route` 三张 LLM 网关表。
 *
 * 两条原则（SPEC §5.4）：
 * - `world_text` 是权威（Python `dumps_world` 原样文本，保留 int/float 区别）；
 *   `world_json` 只是派生，供查询与仪表盘用，**不能反序列化回存档**。
 * - 时间一律 `timestamptz`，存 UTC，界面按 Asia/Shanghai 显示。
 */

export const appUser = pgTable(
  "app_user",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    email: text("email").notNull().unique(),
    displayName: text("display_name"),
    role: text("role").notNull().default("player"),
    /** 白名单：现阶段登录即管理员，保留字段给日后账号隔离 */
    allowed: boolean("allowed").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("app_user_role_check", sql`${t.role} in ('player','admin')`)],
);

export const save = pgTable(
  "save",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => appUser.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** 冻结的规则版本（对应 Python 基线的 git 提交），迁移与对拍靠它认口径 */
    rulesVersion: text("rules_version").notNull(),
    /** 乐观锁，每次写 +1 */
    version: bigint("version", { mode: "number" }).notNull().default(0),
    /** 推进方式（T05-b3）：off（关，默认） / lazy（打开时补算） / background（后台自动） */
    advanceMode: text("advance_mode").notNull().default("off"),
    /** 冗余自 world.auto，便于 Cron 只查需要推进的档 */
    autoOn: boolean("auto_on").notNull().default(false),
    /** act/open/tick/book/admin —— 空旬不可撤靠它判断 */
    lastKind: text("last_kind"),
    /** 历史预留字段：玩家自带 key 后美元预算已作废（SPEC §3.5.4、§5.7、§5.9），当前不拦截 */
    llmBudgetUsd: numeric("llm_budget_usd", { precision: 8, scale: 4 }).notNull().default("0.20"),
    archived: boolean("archived").notNull().default(false),
    /**
     * 组织变更草稿（P1b-2）。
     *
     * **刻意放在 `save` 行、不写进 `world.json`**：工单 §4 要求「草稿不是世界快照中的
     * 新官制」。放在这里，旧引擎读存档时看不到它，草稿就不可能被当成已生效的官制。
     */
    draftPlan: jsonb("draft_plan"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("save_advance_mode_check", sql`${t.advanceMode} in ('off', 'lazy', 'background')`),
    index("save_user_idx").on(t.userId).where(sql`${t.archived} = false`),
    index("save_auto_idx").on(t.autoOn).where(sql`${t.autoOn} = true and ${t.archived} = false`),
    index("save_background_cron_idx")
      .on(t.updatedAt)
      .where(sql`${t.advanceMode} = 'background' and ${t.autoOn} = true and ${t.archived} = false`),
  ],
);

/**
 * 存档轻量索引投影（列表与补算读取 `turn` / `date_label`）。
 * 完整原始 `world.json` 字节唯一权威在 `save_file`；为避免每回合双写大字段，
 * `world_text` 仅保留空串占位、`world_json` 仅写 `{ turn, date }` 轻量摘要以兼容旧库 NOT NULL 约束。
 */
export const worldState = pgTable("world_state", {
  saveId: uuid("save_id")
    .primaryKey()
    .references(() => save.id, { onDelete: "cascade" }),
  turn: integer("turn").notNull(),
  dateLabel: text("date_label").notNull(),
  /** 兼容保留列：完整权威文本现仅存 `save_file(path='world.json')`，此处写空串 */
  worldText: text("world_text").notNull(),
  /** 兼容保留列：仅存轻量 `{ turn, date }` 摘要，不再重复写入整份世界树 */
  worldJson: jsonb("world_json").notNull(),
  /** ABM 户级状态在对象存储里的键（W1/P2，预留） */
  abmRef: text("abm_ref"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * 存档工作目录的整目录快照（W1 落盘层）。
 *
 * 引擎会自己决定要写哪些文件：`world.json`、`log.md`、`backups/`（留 10 份）、
 * `abm_state.npz`、`open_cache.json`、`ticks.jsonl`、`inbox/`（含 `_旬摘.md`）、`.auto.lock`。
 * 这份表按**目录**存，不按文件名白名单存——引擎将来多写一个文件，这里也不会漏。
 * 主键是 (save_id, path)，path 为相对存档根的路径（`/` 分隔），所以 `backups/xxx.json` 也在里面。
 */
export const saveFile = pgTable(
  "save_file",
  {
    saveId: uuid("save_id")
      .notNull()
      .references(() => save.id, { onDelete: "cascade" }),
    /** 相对路径，如 `world.json`、`backups/world-20261027….json`、`inbox/魏芷凝.jsonl` */
    path: text("path").notNull(),
    content: bytea("content").notNull(),
    size: integer("size").notNull(),
    /** 逐字节校验用（导入导出往返、对拍） */
    sha256: text("sha256").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.saveId, t.path] })],
);

/** state_delta_v2 全局逻辑暂存配额；单行锁用于原子预留与回收。 */
export const stateDeltaV2Quota = pgTable(
  "state_delta_v2_quota",
  {
    id: smallint("id").primaryKey().default(1),
    reservedBytes: bigint("reserved_bytes", { mode: "number" }).notNull().default(0),
    rowCount: smallint("row_count").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("state_delta_v2_quota_singleton_check", sql`${t.id} = 1`),
    check("state_delta_v2_quota_bytes_check", sql`${t.reservedBytes} >= 0 and ${t.reservedBytes} <= 268435456`),
    check("state_delta_v2_quota_rows_check", sql`${t.rowCount} >= 0 and ${t.rowCount} <= 128`),
  ],
);

/** 活跃暂存会话。墓碑拆入独立表，但共用 128 行配额计数。 */
export const stateDeltaV2Session = pgTable(
  "state_delta_v2_session",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => appUser.id),
    saveId: uuid("save_id").notNull().references(() => save.id),
    requestKey: uuid("request_key").notNull(),
    generation: integer("generation").notNull().default(1),
    status: text("status").notNull().default("prepared"),
    artifactId: text("artifact_id").notNull(),
    sealedVersion: text("sealed_version").notNull(),
    metadata: jsonb("metadata").notNull().default({}),
    inputManifestSha256: text("input_manifest_sha256").notNull(),
    fullDirectorySha256: text("full_directory_sha256").notNull(),
    attemptCount: smallint("attempt_count").notNull().default(1),
    retryable: boolean("retryable").notNull().default(false),
    resultSummary: jsonb("result_summary"),
    reservedBytes: bigint("reserved_bytes", { mode: "number" }).notNull().default(134217728),
    logicalBytes: bigint("logical_bytes", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("state_delta_v2_session_idempotency_unique").on(t.userId, t.saveId, t.requestKey),
    index("state_delta_v2_session_expiry_idx").on(t.expiresAt),
    check("state_delta_v2_session_generation_check", sql`${t.generation} >= 1 and ${t.generation} <= 2`),
    check("state_delta_v2_session_status_check", sql`${t.status} in ('prepared','running','staged','failed','completed','conflict')`),
    check("state_delta_v2_session_attempt_check", sql`${t.attemptCount} >= 1 and ${t.attemptCount} <= 2`),
    check("state_delta_v2_session_metadata_check", sql`octet_length(${t.metadata}::text) <= 16384`),
    check("state_delta_v2_session_reserved_check", sql`${t.reservedBytes} >= 0 and ${t.reservedBytes} <= 134217728`),
    check("state_delta_v2_session_logical_check", sql`${t.logicalBytes} >= 0 and ${t.logicalBytes} <= 134217728`),
  ],
);

/** 分片只存一份正文；generation 是迟到写入的 fencing token。 */
export const stateDeltaV2Chunk = pgTable(
  "state_delta_v2_chunk",
  {
    sessionId: uuid("session_id").notNull().references(() => stateDeltaV2Session.id, { onDelete: "cascade" }),
    generation: integer("generation").notNull(),
    direction: text("direction").notNull(),
    chunkIndex: integer("chunk_index").notNull(),
    body: bytea("body").notNull(),
    byteLength: integer("byte_length").notNull(),
    sha256: text("sha256").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.generation, t.direction, t.chunkIndex] }),
    check("state_delta_v2_chunk_generation_check", sql`${t.generation} > 0`),
    check("state_delta_v2_chunk_direction_check", sql`${t.direction} in ('input','output')`),
    check("state_delta_v2_chunk_index_check", sql`${t.chunkIndex} >= 0 and ${t.chunkIndex} < 43`),
    check("state_delta_v2_chunk_length_check", sql`${t.byteLength} >= 0 and ${t.byteLength} <= 1572864 and octet_length(${t.body}) = ${t.byteLength}`),
    check("state_delta_v2_chunk_sha_check", sql`${t.sha256} ~ '^[a-f0-9]{64}$'`),
  ],
);

/** 文件目录清单与会话元数据分表，4096 条路径不挤进 16 KiB 会话行。 */
export const stateDeltaV2File = pgTable(
  "state_delta_v2_file",
  {
    sessionId: uuid("session_id").notNull().references(() => stateDeltaV2Session.id, { onDelete: "cascade" }),
    generation: integer("generation").notNull(),
    direction: text("direction").notNull(),
    manifestIndex: integer("manifest_index").notNull(),
    path: text("path").notNull(),
    byteLength: bigint("byte_length", { mode: "number" }).notNull(),
    sha256: text("sha256").notNull(),
  },
  (t) => [
    primaryKey({ name: "state_delta_v2_file_pk", columns: [t.sessionId, t.generation, t.direction, t.manifestIndex] }),
    uniqueIndex("state_delta_v2_file_path_unique").on(t.sessionId, t.generation, t.direction, t.path),
    check("state_delta_v2_file_generation_check", sql`${t.generation} > 0`),
    check("state_delta_v2_file_direction_check", sql`${t.direction} in ('input','output')`),
    check("state_delta_v2_file_index_check", sql`${t.manifestIndex} >= 0 and ${t.manifestIndex} < 4096`),
    check("state_delta_v2_file_path_check", sql`length(${t.path}) > 0 and octet_length(${t.path}) <= 4096`),
    check("state_delta_v2_file_length_check", sql`${t.byteLength} >= 0`),
    check("state_delta_v2_file_sha_check", sql`${t.sha256} ~ '^[a-f0-9]{64}$'`),
  ],
);

/** 墓碑保留幂等键与代次，正文已释放且至少保留 24 小时。 */
export const stateDeltaV2Tombstone = pgTable(
  "state_delta_v2_tombstone",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id").notNull().references(() => appUser.id),
    saveId: uuid("save_id").notNull().references(() => save.id),
    requestKey: uuid("request_key").notNull(),
    generation: integer("generation").notNull(),
    expiredAt: timestamp("expired_at", { withTimezone: true }).notNull(),
    retainUntil: timestamp("retain_until", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("state_delta_v2_tombstone_idempotency_unique").on(t.userId, t.saveId, t.requestKey),
    index("state_delta_v2_tombstone_retention_idx").on(t.retainUntil),
    check("state_delta_v2_tombstone_generation_check", sql`${t.generation} > 0`),
    check("state_delta_v2_tombstone_retention_check", sql`${t.retainUntil} >= ${t.expiredAt} + interval '24 hours'`),
  ],
);

/** 阶段 1 J5-P1-V2 持久可信来源授权账本（保留审计历史、支持单档即时撤销与双密钥平滑轮换）。 */
export const versionBindingProvenance = pgTable(
  "version_binding_provenance",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => appUser.id, { onDelete: "no action" }),
    saveId: uuid("save_id")
      .notNull()
      .references(() => save.id, { onDelete: "no action" }),
    artifactId: text("artifact_id").notNull(),
    originKind: text("origin_kind").notNull(),
    bindingSha256: text("binding_sha256").notNull(),
    bindingSignature: text("binding_signature").notNull(),
    boundAtSaveVersion: integer("bound_at_save_version").notNull(),
    boundStateDigest: text("bound_state_digest").notNull(),
    keyId: text("key_id").notNull(),
    attestationMac: text("attestation_mac").notNull(),
    status: text("status").notNull().default("active"),
    issuedBy: text("issued_by").notNull(),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull().defaultNow(),
    supersedesId: uuid("supersedes_id").references((): AnyPgColumn => versionBindingProvenance.id, {
      onDelete: "no action",
    }),
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedReason: text("revoked_reason"),
  },
  (t) => [
    uniqueIndex("version_binding_provenance_active_unique")
      .on(t.userId, t.saveId)
      .where(sql`${t.status} = 'active'`),
    index("version_binding_provenance_lookup_idx")
      .on(t.userId, t.saveId, t.bindingSha256)
      .where(sql`${t.status} = 'active'`),
    index("version_binding_provenance_audit_idx").on(t.saveId, t.issuedAt.desc()),
    check("version_binding_provenance_artifact_check", sql`length(btrim(${t.artifactId})) > 0`),
    check(
      "version_binding_provenance_origin_kind_check",
      sql`${t.originKind} in ('system_init', 'explicit_upgrade', 'controlled_backfill')`,
    ),
    check("version_binding_provenance_binding_sha_check", sql`${t.bindingSha256} ~ '^[a-f0-9]{64}$'`),
    check(
      "version_binding_provenance_binding_sig_check",
      sql`${t.bindingSignature} ~ '^sha256:[a-f0-9]{64}$'`,
    ),
    check("version_binding_provenance_save_version_check", sql`${t.boundAtSaveVersion} >= 0`),
    check(
      "version_binding_provenance_state_digest_check",
      sql`${t.boundStateDigest} ~ '^sha256:[a-f0-9]{64}$'`,
    ),
    check("version_binding_provenance_key_id_check", sql`${t.keyId} ~ '^[A-Za-z0-9_-]{1,32}$'`),
    check(
      "version_binding_provenance_mac_check",
      sql`${t.attestationMac} ~ '^hmac-sha256:[a-f0-9]{64}$'`,
    ),
    check(
      "version_binding_provenance_status_check",
      sql`${t.status} in ('active', 'superseded', 'revoked')`,
    ),
    check(
      "version_binding_provenance_issued_by_check",
      sql`length(btrim(${t.issuedBy})) > 0 and octet_length(${t.issuedBy}) <= 64`,
    ),
    check(
      "version_binding_provenance_revoked_reason_check",
      sql`${t.revokedReason} is null or octet_length(${t.revokedReason}) <= 512`,
    ),
    check(
      "version_binding_provenance_status_consistency_check",
      sql`((${t.status} = 'active' and ${t.revokedAt} is null and ${t.supersededAt} is null) or (${t.status} = 'superseded' and ${t.supersededAt} is not null and ${t.revokedAt} is null) or (${t.status} = 'revoked' and ${t.revokedAt} is not null and ${t.supersededAt} is null))`,
    ),
    check(
      "version_binding_provenance_supersedes_self_check",
      sql`${t.supersedesId} is null or ${t.supersedesId} <> ${t.id}`,
    ),
  ],
);

export const snapshot = pgTable("snapshot",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    saveId: uuid("save_id")
      .notNull()
      .references(() => save.id, { onDelete: "cascade" }),
    turn: integer("turn").notNull(),
    kind: text("kind").notNull(),
    worldText: text("world_text").notNull(),
    abmRef: text("abm_ref"),
    /** 该快照之后第一条 event_log.seq（撤销时作废其后） */
    eventSeq: bigint("event_seq", { mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("snapshot_save_idx").on(t.saveId, t.id),
    check("snapshot_kind_check", sql`${t.kind} in ('act','open','tick','book','admin','import')`),
  ],
);

export const eventLog = pgTable(
  "event_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    saveId: uuid("save_id")
      .notNull()
      .references(() => save.id, { onDelete: "cascade" }),
    /** 存档内序号，起居注顺序靠它 */
    seq: bigint("seq", { mode: "number" }).notNull(),
    turn: integer("turn").notNull(),
    kind: text("kind").notNull(),
    /** 起居注行原文，与 Python 逐字节一致 */
    line: text("line").notNull(),
    /** 完整结算 JSON */
    res: jsonb("res"),
    edictText: text("edict_text"),
    actor: text("actor"),
    report: text("report"),
    reportSrc: text("report_src"),
    /** 被撤销 */
    voided: boolean("voided").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("event_log_save_seq_key").on(t.saveId, t.seq),
    index("event_log_turn_idx").on(t.saveId, t.turn),
    check(
      "event_log_report_src_check",
      sql`${t.reportSrc} is null or ${t.reportSrc} in ('model','template','none')`,
    ),
  ],
);

export const memorial = pgTable(
  "memorial",
  {
    /** E 编号或 R 回合·类·省 */
    id: text("id").notNull(),
    saveId: uuid("save_id")
      .notNull()
      .references(() => save.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    author: text("author").notNull(),
    status: text("status").notNull(),
    body: text("body"),
    /** 拟办命令：准奏时交引擎执行 */
    cmd: jsonb("cmd"),
    piao: text("piao"),
    pihong: text("pihong"),
    /** 余旬 / 余 tick */
    due: integer("due"),
    mergedInto: text("merged_into"),
    turnIn: integer("turn_in").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.saveId, t.id] }),
    index("memorial_status_idx").on(t.saveId, t.status),
    check(
      "memorial_status_check",
      sql`${t.status} in ('queued','piao','pihong','liuzhong','throne','approved','rejected','expired','merged')`,
    ),
  ],
);

export const inboxItem = pgTable(
  "inbox_item",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    saveId: uuid("save_id")
      .notNull()
      .references(() => save.id, { onDelete: "cascade" }),
    toName: text("to_name").notNull(),
    /** 0 只记录 1 通知 2 会商 3 上奏 */
    lvl: smallint("lvl").notNull(),
    kind: text("kind").notNull(),
    refId: text("ref_id"),
    text: text("text").notNull(),
    ccSilijian: boolean("cc_silijian").notNull().default(false),
    turn: integer("turn").notNull(),
    wokeAt: timestamp("woke_at", { withTimezone: true }),
    readAt: timestamp("read_at", { withTimezone: true }),
    voided: boolean("voided").notNull().default(false),
  },
  (t) => [
    index("inbox_to_idx").on(t.saveId, t.toName, t.readAt),
    check("inbox_lvl_check", sql`${t.lvl} between 0 and 3`),
  ],
);

export const npcCard = pgTable(
  "npc_card",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    /** 为空 = 全局默认角色卡 */
    saveId: uuid("save_id").references(() => save.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    persona: text("persona"),
    /** 行事风格（对话风格与建议倾向；不影响任何数值） */
    conduct: text("conduct"),
    voice: text("voice"),
    selfRef: text("self_ref"),
    examples: jsonb("examples").notNull().default(sql`'[]'::jsonb`),
    tts: boolean("tts").notNull().default(false),
    /**
     * 内容尺度（SPEC §3.7／§4.9「角色尺度」）：庄重／含蓄／亲密／自定义。
     * 空 = 含蓄（默认，即原 §3.7 标准）；只影响情感与亲密表达，不改数值与铁律。
     */
    scale: text("scale"),
    /** 「自定义」档的玩家描述，最长 300 字；由接口校验长度 */
    scaleNote: text("scale_note"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("npc_card_save_name_key").on(t.saveId, t.name),
    check(
      "npc_card_scale_check",
      sql`${t.scale} is null or ${t.scale} in ('庄重','含蓄','亲密','自定义')`,
    ),
    check(
      "npc_card_scale_note_check",
      sql`${t.scaleNote} is null or char_length(${t.scaleNote}) <= 300`,
    ),
  ],
);

/**
 * 对话设置（SPEC §4.9「对话设置」）。
 *
 * **每个账号一行**，对本账号所有存档生效；没有记录时一律按默认值
 * （适中 / 24 / 平衡）处理，不在迁移里给所有用户插行。
 * 只影响对话的篇幅、记忆条数与用词语气，不改任何数值。
 */
export const userChatSetting = pgTable(
  "user_chat_setting",
  {
    userId: uuid("user_id")
      .primaryKey()
      .references(() => appUser.id, { onDelete: "cascade" }),
    /** 篇幅：简短／适中／详尽 */
    length: text("length").notNull().default("适中"),
    /** 每次对话带最近多少条消息：12／24／40 */
    historyLimit: integer("history_limit").notNull().default(24),
    /** 用词：稳重／平衡／多变（对应温度 0.5／0.7／0.9） */
    tone: text("tone").notNull().default("平衡"),
    /** 导演提示开关：默认开；关闭时不触发、不调模型，并作废未用提示（SPEC §4.9 第 7 条） */
    directorEnabled: boolean("director_enabled").notNull().default(true),
    /** 导演提示触发间隔（玩家轮数）：默认 8，合法 4–16（SPEC §4.9 第 1 条） */
    directorEveryN: integer("director_every_n").notNull().default(8),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("user_chat_setting_length_check", sql`${t.length} in ('简短','适中','详尽')`),
    check("user_chat_setting_history_limit_check", sql`${t.historyLimit} in (12,24,40)`),
    check("user_chat_setting_tone_check", sql`${t.tone} in ('稳重','平衡','多变')`),
    check("user_chat_setting_director_every_n_check", sql`${t.directorEveryN} between 4 and 16`),
  ],
);

export const npcMemory = pgTable(
  "npc_memory",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    saveId: uuid("save_id")
      .notNull()
      .references(() => save.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    turnFrom: integer("turn_from").notNull(),
    turnTo: integer("turn_to").notNull(),
    /** ≤300 字 */
    summary: text("summary").notNull(),
    voided: boolean("voided").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("npc_memory_idx").on(t.saveId, t.name, t.turnTo)],
);

export const tickRun = pgTable(
  "tick_run",
  {
    saveId: uuid("save_id")
      .notNull()
      .references(() => save.id, { onDelete: "cascade" }),
    /** `YYYY-MM-DD@早` / `@12:00` / `@19:00`（上海日期） */
    slot: text("slot").notNull(),
    status: text("status").notNull(),
    turnFrom: integer("turn_from"),
    turnTo: integer("turn_to"),
    woke: jsonb("woke"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.saveId, t.slot] }),
    check(
      "tick_run_status_check",
      sql`${t.status} in ('running','done','skip_edict','missed','error')`,
    ),
  ],
);

export const llmUsage = pgTable(
  "llm_usage",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    saveId: uuid("save_id").references(() => save.id, { onDelete: "set null" }),
    userId: uuid("user_id").references(() => appUser.id, { onDelete: "set null" }),
    stage: text("stage").notNull(),
    model: text("model").notNull(),
    tokensIn: integer("tokens_in").notNull().default(0),
    tokensOut: integer("tokens_out").notNull().default(0),
    /** 历史预留字段：玩家自带 key 后不计美元费用（SPEC §5.7），现固定写入 "0" */
    costUsd: numeric("cost_usd", { precision: 10, scale: 6 }).notNull().default("0"),
    ms: integer("ms"),
    ok: boolean("ok").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("llm_usage_day_idx").on(t.saveId, t.createdAt)],
);

export const openCache = pgTable(
  "open_cache",
  {
    saveId: uuid("save_id")
      .notNull()
      .references(() => save.id, { onDelete: "cascade" }),
    /** sha256("o1|" + 规范化旨意)[:16] */
    key: char("key", { length: 16 }).notNull(),
    plan: jsonb("plan").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.saveId, t.key] })],
);

export const turnSnapshot = pgTable(
  "turn_snapshot",
  {
    saveId: uuid("save_id")
      .notNull()
      .references(() => save.id, { onDelete: "cascade" }),
    turn: integer("turn").notNull(),
    tc: numeric("tc", { precision: 10, scale: 1 }),
    nt: numeric("nt", { precision: 10, scale: 1 }),
    grain: numeric("grain", { precision: 10, scale: 1 }),
    minxin: smallint("minxin"),
    beilu: smallint("beilu"),
    wokou: smallint("wokou"),
    dang: smallint("dang"),
    prov: jsonb("prov"),
    fac: jsonb("fac"),
    loy: jsonb("loy"),
    soc: jsonb("soc"),
    voided: boolean("voided").notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.saveId, t.turn] })],
);

export const idempotency = pgTable("idempotency", {
  key: text("key").primaryKey(),
  userId: uuid("user_id").notNull(),
  response: jsonb("response").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// ── 角色对话（P2-1，SPEC §4.9／§4.12）──────────────────────────────
//
// 本期只做「单聊」。`kind` 预留 `meeting`，但会议表关系、参会关系、纪要与决议
// 不在本期内，不能因为这里有个枚举值就声称会议已实现。
//
// 会话按 **存档 + 稳定人物 ID** 唯一：同一人物兼任多个部门仍然只有一个单聊会话。
// 旧档没有 org_ext、没有稳定 ID 时，服务层用 `legacy:<姓名>` 作兼容键；这只是一个
// 兼容投影，不是新的权威人物 ID。
//
// 所有读取都必须同时带 `user_id` 与 `save_id`（CLAUDE.md 硬性规则 4）。

export const conversation = pgTable(
  "conversation",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => appUser.id, { onDelete: "cascade" }),
    saveId: uuid("save_id")
      .notNull()
      .references(() => save.id, { onDelete: "cascade" }),
    /** direct=单聊；meeting=会议（预留，本期不创建） */
    kind: text("kind").notNull().default("direct"),
    /** 单聊：稳定人物 ID 或旧档 `legacy:<姓名>`；会议为 null */
    characterId: text("character_id"),
    /** 单聊：会话建立时的姓名快照；会议为 null */
    characterName: text("character_name"),
    /** 会议主题；单聊为 null */
    title: text("title"),
    /** 会议议题；可空 */
    agenda: text("agenda"),
    /** 会议创建时的组织版本；旧档无 org_ext 时为 null */
    orgRevision: integer("org_revision"),
    /** active=进行中；paused=暂停；ended=结束；canceled=取消；closed=旧兼容值 */
    status: text("status").notNull().default("active"),
    /**
     * 当前召见段（从 1 开始）。保留历史分段；单聊轮数不限，续聊无需增加段号。
     *
     * SPEC §4.9 的「每日 20 轮」仍是待确认草案：本期**不实现每日上限**，
     * 也不在这里写死任何每日数值。
     */
    summonNo: integer("summon_no").notNull().default(1),
    /** 乐观锁：新消息、再次召见时 +1 */
    version: bigint("version", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("conversation_direct_key")
      .on(t.saveId, t.characterId)
      .where(sql`${t.kind} = 'direct'`),
    index("conversation_user_idx").on(t.userId, t.saveId, t.kind),
    check("conversation_kind_check", sql`${t.kind} in ('direct','meeting')`),
    check(
      "conversation_status_check",
      sql`${t.status} in ('active','paused','ended','canceled','closed')`,
    ),
    check("conversation_summon_check", sql`${t.summonNo} >= 1`),
    // 单聊必须有稳定人物键/姓名；会议必须有主题。两种用途不能混成半截记录。
    check(
      "conversation_identity_check",
      sql`(${t.kind} = 'direct' and ${t.characterId} is not null and ${t.characterName} is not null) or (${t.kind} = 'meeting' and ${t.title} is not null)`,
    ),
  ],
);

export const message = pgTable(
  "message",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversation.id, { onDelete: "cascade" }),
    /** 冗余用户/存档：查询不必先 join，同时把跨用户过滤写在最外层 */
    userId: uuid("user_id")
      .notNull()
      .references(() => appUser.id, { onDelete: "cascade" }),
    saveId: uuid("save_id")
      .notNull()
      .references(() => save.id, { onDelete: "cascade" }),
    /** player=皇上；character=角色 */
    role: text("role").notNull(),
    /** 角色回复的人物稳定 ID；玩家消息为 null */
    characterId: text("character_id"),
    body: text("body").notNull().default(""),
    /** 会话内单调序号，玩家与回复各占一条 */
    seq: integer("seq").notNull(),
    /** 召见段：与 conversation.summonNo 对应 */
    summonNo: integer("summon_no").notNull(),
    /** 段内轮次：一条玩家消息与其角色回复共用同一轮号 */
    roundNo: integer("round_no").notNull(),
    /** 玩家的请求幂等键；角色回复存 `reply:<玩家键>`（只有玩家键参与局部唯一约束） */
    idempotencyKey: text("idempotency_key").notNull(),
    /** 同键载荷指纹：同键异载荷拒绝 */
    requestFingerprint: text("request_fingerprint"),
    /** pending=生成中；done=完成；failed=失败（可单独重试角色回复） */
    status: text("status").notNull().default("pending"),
    /** 失败原因（只给人看的短句，不含密钥） */
    error: text("error"),
    /**
     * 生成尝试序号。每次发送/重试 +1；收尾必须带同一个 token/attempt，
     * 迟到的旧请求不能覆盖新尝试。
     */
    generationAttempt: integer("generation_attempt").notNull().default(0),
    /** 本次生成持有权令牌；旧 attempt 的收尾条件更新会因 token 不符而 0 行 */
    generationToken: text("generation_token"),
    /** 租约到期时间；过期的 pending 视为进程中断，可回收为 failed */
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("message_conversation_seq_key").on(t.conversationId, t.seq),
    // 只约束玩家消息的幂等键；角色回复的 `reply:<键>` 不参与，避免与玩家
    // 恰好同名的键互相撞车。
    uniqueIndex("message_player_idem_key")
      .on(t.conversationId, t.idempotencyKey)
      .where(sql`${t.role} = 'player'`),
    index("message_conversation_idx").on(t.conversationId, t.seq),
    index("message_user_save_idx").on(t.userId, t.saveId),
    check("message_role_check", sql`${t.role} in ('player','character')`),
    check("message_status_check", sql`${t.status} in ('pending','done','failed')`),
    check("message_seq_check", sql`${t.seq} >= 1`),
    check("message_summon_check", sql`${t.summonNo} >= 1 and ${t.roundNo} >= 1`),
    check("message_generation_attempt_check", sql`${t.generationAttempt} >= 0`),
  ],
);

// ── 导演提示（SPEC §4.9；A⑨ 运行服务）────────────────────────────
//
// 每条提示只属于产生它的那一场单聊：挂在 conversation 上，带 save_id/user_id
// 冗余过滤；不进 message 表、不进存档备份、不进导出与任何意图识别输入。
// 委员会约束：每会话最多一条「未使用且未作废」的提示由**部分唯一索引**保证，
// 取用必须是一条原子 UPDATE（把未用标为已用并返回），并发时只有一个拿到。
export const directorNote = pgTable(
  "director_note",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversation.id, { onDelete: "cascade" }),
    saveId: uuid("save_id")
      .notNull()
      .references(() => save.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => appUser.id, { onDelete: "cascade" }),
    /** 成功生成的提示正文；空串只用于「本次触发但没出提示/失败」的占位行 */
    note: text("note").notNull().default(""),
    /** unused=可注入；used=已用/本次触发已消费；voided=关闭开关时作废 */
    status: text("status").notNull().default("unused"),
    /** 触发它的玩家消息 seq；每个会话每个玩家轮次最多一次触发 */
    triggerSeq: integer("trigger_seq").notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // 委员会第 2 条：同一会话最多一条未使用且未作废的提示（数据库保证，不靠代码判断）。
    uniqueIndex("director_note_one_unused_per_conversation")
      .on(t.conversationId)
      .where(sql`${t.status} = 'unused'`),
    // 同一玩家轮次只允许一次触发占位，防并发 after() 重复生成。
    uniqueIndex("director_note_conversation_trigger_key").on(t.conversationId, t.triggerSeq),
    index("director_note_lookup_idx").on(t.conversationId, t.saveId, t.userId, t.status),
    index("director_note_user_idx").on(t.userId, t.status),
    check("director_note_status_check", sql`${t.status} in ('unused','used','voided')`),
    check("director_note_trigger_seq_check", sql`${t.triggerSeq} >= 1`),
    check("director_note_length_check", sql`char_length(${t.note}) <= 120`),
    check(
      "director_note_unused_nonempty_check",
      sql`${t.status} <> 'unused' or char_length(${t.note}) > 0`,
    ),
  ],
);

// ── 会议（P2-2，SPEC §4.13）──────────────────────────────────────
//
// 会议复用 `conversation` / `message`：conversation.kind='meeting'，message 仍是
// 角色发言。参会关系、轮次、纪要与决议草稿单独成表。决议本期只到「待办理」，
// 不执行、不掷骰、不调用引擎。

export const meetingParticipant = pgTable(
  "meeting_participant",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => conversation.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => appUser.id, { onDelete: "cascade" }),
    saveId: uuid("save_id")
      .notNull()
      .references(() => save.id, { onDelete: "cascade" }),
    /** 稳定人物 ID；旧档为 `legacy:<姓名>` */
    characterId: text("character_id").notNull(),
    characterName: text("character_name").notNull(),
    /** 入会时的任职/身份快照（jsonb 数组，不改历史） */
    posts: jsonb("posts").notNull().default(sql`'[]'::jsonb`),
    /** 入会时的组织版本；旧档无 org_ext 为 null */
    orgRevision: integer("org_revision"),
    status: text("status").notNull().default("joined"),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
    leftAt: timestamp("left_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // 同一人物兼多职也只入会一次
    unique("meeting_participant_meeting_character_key").on(t.meetingId, t.characterId),
    index("meeting_participant_user_idx").on(t.userId, t.saveId),
    check("meeting_participant_status_check", sql`${t.status} in ('joined','left')`),
  ],
);

export const meetingRound = pgTable(
  "meeting_round",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => conversation.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => appUser.id, { onDelete: "cascade" }),
    saveId: uuid("save_id")
      .notNull()
      .references(() => save.id, { onDelete: "cascade" }),
    roundNo: integer("round_no").notNull(),
    /** running=待点名/待下一位；generating=正在生成；paused/done/failed/canceled */
    status: text("status").notNull().default("running"),
    /** 本轮发言人队列（稳定人物 ID，已去重） */
    queue: jsonb("queue").notNull().default(sql`'[]'::jsonb`),
    /** 下一位在 queue 中的下标；生成前先推进，保证刷新不重放 */
    cursor: integer("cursor").notNull().default(0),
    /** 本轮最多几次模型调用（=队列长度，开始前返回给界面） */
    maxCalls: integer("max_calls").notNull().default(0),
    /**
     * 生成失效版本：每次生成/重试 +1；暂停/结束/取消也 +1 并清空 token。
     * 收尾必须同时匹配 token + messageId，否则只丢弃自己那条。
     */
    generationEpoch: integer("generation_epoch").notNull().default(0),
    /** 本次生成持有权令牌 */
    generationToken: text("generation_token"),
    /** 本次生成对应的发言 message.id；用于区分「同一轮的下一条」 */
    generationMessageId: uuid("generation_message_id"),
    /** 生成租约；过期 generating 视为断线，可回收 */
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("meeting_round_meeting_round_key").on(t.meetingId, t.roundNo),
    index("meeting_round_user_idx").on(t.userId, t.saveId),
    check(
      "meeting_round_status_check",
      sql`${t.status} in ('running','generating','paused','done','failed','canceled')`,
    ),
    check("meeting_round_cursor_check", sql`${t.cursor} >= 0 and ${t.maxCalls} >= 0`),
    check("meeting_round_round_check", sql`${t.roundNo} >= 1`),
    check("meeting_round_generation_epoch_check", sql`${t.generationEpoch} >= 0`),
  ],
);

export const meetingSummary = pgTable(
  "meeting_summary",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => conversation.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => appUser.id, { onDelete: "cascade" }),
    saveId: uuid("save_id")
      .notNull()
      .references(() => save.id, { onDelete: "cascade" }),
    /** 纪要引用的发言 ID；生成时锁定，不随后续发言漂移 */
    sourceMessageIds: jsonb("source_message_ids").notNull().default(sql`'[]'::jsonb`),
    /** 生成时最大的消息 seq，判断纪要是否已落后 */
    sourceSeq: integer("source_seq").notNull().default(0),
    /** 意见、分歧、待办、决议候选分开存，不把建议混成已执行 */
    opinions: jsonb("opinions").notNull().default(sql`'[]'::jsonb`),
    disagreements: jsonb("disagreements").notNull().default(sql`'[]'::jsonb`),
    todos: jsonb("todos").notNull().default(sql`'[]'::jsonb`),
    candidates: jsonb("candidates").notNull().default(sql`'[]'::jsonb`),
    /** 实际使用的模型 ID（只做审计，不参与路由） */
    model: text("model"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("meeting_summary_meeting_key").on(t.meetingId),
    index("meeting_summary_user_idx").on(t.userId, t.saveId),
  ],
);

export const resolutionDraft = pgTable(
  "resolution_draft",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    meetingId: uuid("meeting_id")
      .notNull()
      .references(() => conversation.id, { onDelete: "cascade" }),
    summaryId: uuid("summary_id")
      .notNull()
      .references(() => meetingSummary.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => appUser.id, { onDelete: "cascade" }),
    saveId: uuid("save_id")
      .notNull()
      .references(() => save.id, { onDelete: "cascade" }),
    /** 纪要里的候选 ID；同一会议同一候选只创建一份草稿 */
    candidateId: text("candidate_id").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    sourceMessageIds: jsonb("source_message_ids").notNull().default(sql`'[]'::jsonb`),
    /** 确认时的会议版本；本期只是版本绑定，不是执行结果 */
    version: bigint("version", { mode: "number" }).notNull(),
    /** 本期固定「待办理」；正式执行属 W5c/P3 */
    status: text("status").notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("resolution_draft_meeting_candidate_key").on(t.meetingId, t.candidateId),
    index("resolution_draft_user_idx").on(t.userId, t.saveId),
    check("resolution_draft_status_check", sql`${t.status} = 'pending'`),
  ],
);

// ── 角色页部门展示顺序（R14）────────────────────────────────────
//
// 只存**展示偏好**：不写 world.json / org_ext，也不改 save.version。
// 同一父级（组织 ID 或旧档分组键）一行；`department_ids` 是有序的部门稳定键。

export const departmentOrder = pgTable(
  "department_order",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => appUser.id, { onDelete: "cascade" }),
    saveId: uuid("save_id")
      .notNull()
      .references(() => save.id, { onDelete: "cascade" }),
    /** 父组织 ID（`unit:<id>`）或旧档分组键（`name:<名称>`） */
    parentKey: text("parent_key").notNull(),
    /** 有序部门稳定键；显示时按合并规则过滤已撤编/不存在的键 */
    departmentIds: jsonb("department_ids").notNull().default(sql`'[]'::jsonb`),
    /** 乐观锁：PUT 带 expectedVersion */
    version: bigint("version", { mode: "number" }).notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.saveId, t.parentKey] }),
    index("department_order_save_idx").on(t.saveId, t.userId),
  ],
);

// ── 立绘（SPEC §3.9、R15）────────────────────────────────────────
//
// 一位角色多套形象，按「服装 × 表情 × 状态」组织；比例统一 2:3（见
// `src/lib/portrait/core.ts`，比例只定义一处）。
//
// 图片字节存 `save_file`（与 world.json、inbox 同一个 blob 表），
// 所以导出/复制/撤销沿用的是同一套目录机制，不需要第二套文件存储。
// 这一行只存**元数据**：谁的、什么标签、尺寸、是否选中。
//
// ## 身份：`character_id` 是唯一权威，`character_key` 只是原始写法
//
// 审阅 R17-2：同一人物可能同时存在「姓名写法」的旧行（启用 `org_ext` 之前上传）
// 与「稳定 ID 写法」的新行。唯一约束若建在 `character_key` 上，两种写法各占一份，
// 于是同一「服装×表情×状态」能存两张——**换个写法就绕过了唯一性**。
//
// 现在：
// - `character_id` 是**规范化后的身份**（有 `org_ext` 时是稳定 ID，旧档是姓名）；
// - 唯一约束建在 `(save_id, character_id, outfit, expression, state)`；
// - `character_key` 保留原样，只用于「这一行当初是哪种写法」的追溯，
//   读取时仍按全部别名匹配（旧数据不丢）。
//
// 迁移 `0008` 会把已有行按当时的 `world.org_ext` 回填 `character_id`。

export const portrait = pgTable(
  "portrait",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    saveId: uuid("save_id")
      .notNull()
      .references(() => save.id, { onDelete: "cascade" }),
    /** 规范化身份：有 org_ext 时是稳定人物 ID，旧档是引擎姓名。唯一性以它为准 */
    characterId: text("character_id").notNull(),
    /** 原始写法（可能是姓名，也可能是稳定 ID）。只作追溯，不参与唯一性 */
    characterKey: text("character_key").notNull(),
    /** 服装（自由标签，如「朝服」「常服」「甲胄」） */
    outfit: text("outfit").notNull().default("常态"),
    /** 表情（自由标签） */
    expression: text("expression").notNull().default("平静"),
    /** 状态（自由标签） */
    state: text("state").notNull().default("常态"),
    /** 图片在本应用 blob 表里的路径（`portraits/<id>.png`） */
    path: text("path").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    /** 当前选中。同一身份至多一条为 true（应用层在事务里保证） */
    selected: boolean("selected").notNull().default(false),
    /** 来源：玩家上传 / 玩家手动选 / AI 建议。手动优先于 AI（§3.9） */
    source: text("source").notNull().default("upload"),
    /**
     * `active`：当前可用行；`duplicate`：迁移 0008 发现的历史重复行。
     *
     * 不删任何一行、不删任何字节：重复行保留原标签、原路径、原 character_key 与
     * 原 created_at，`duplicate_of` 指向同组保留行，便于审计与后续人工处理。
     */
    status: text("status").notNull().default("active"),
    duplicateOf: uuid("duplicate_of").references((): AnyPgColumn => portrait.id, {
      onDelete: "set null",
    }),
    duplicateReason: text("duplicate_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("portrait_save_character_idx").on(t.saveId, t.characterId),
    index("portrait_duplicate_idx").on(t.saveId, t.duplicateOf).where(sql`${t.duplicateOf} is not null`),
    // 同一人物（规范化身份）同一「服装×表情×状态」只能有一张 **active**。
    // 建在 character_id 上，所以「姓名行 + 稳定 ID 行」绕不过去（审阅 R17-2）；
    // 重复行保留在表里但不参与这个唯一性，迁移不删图（审阅 R17-5）。
    uniqueIndex("portrait_save_character_combo_active_key")
      .on(t.saveId, t.characterId, t.outfit, t.expression, t.state)
      .where(sql`${t.status} = 'active'`),
    // 与迁移 0008_ancient_thunderbird.sql 对齐
    check("portrait_status_check", sql`${t.status} in ('active','duplicate')`),
  ],
);

/**
 * 归档导入的分片暂存（审阅 R17-1）。
 *
 * ## 为什么需要它
 *
 * 归档是「world 原始字节 + 全部立绘字节」的单个 JSON。两张合法立绘
 * （各约 1.6 MB）导出的归档就有 4.3 MB，超过导入入口 4 MB 的上限——
 * 这不是「上限调大点」能解决的：图片越多，单包越大，**平台上限是硬的**。
 *
 * 所以导入改成**分片协议**：
 *
 * 1. 客户端 `POST /api/saves/import?phase=begin` 开一个 `import_id`；
 * 2. 把归档切成多片，每片 `POST .../import?phase=chunk&import_id=…&index=k`
 *    （每片远小于平台上限）；
 * 3. `POST .../import?phase=commit&import_id=…` 校验分片齐全、按序拼回**原始字节**，
 *    再走原有的一次性导入。
 *
 * 拼回的是**原始归档字节**，所以世界字节的 sha256、立绘字节、标签、
 * 人物关联与当前选择都不受影响——分片只改「怎么传」，不改「传的是什么」。
 *
 * 这一行只有 `payload`（已收到的分片字节）与预期片数；`commit` 成功后连同
 * 新建的存档一起删除。
 */
export const importBatch = pgTable(
  "import_batch",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => appUser.id, { onDelete: "cascade" }),
    /** 预期分片数；`commit` 时必须收齐 */
    totalChunks: integer("total_chunks").notNull(),
    /** 已收到的分片字节（按 index 拼接）。分片之间边界由 `index` 决定 */
    payload: bytea("payload").notNull(),
    /** 已经收到哪些 index（JSON 数组），用于发现缺片与重复片 */
    received: jsonb("received").notNull().default(sql`'[]'::jsonb`),
    /** 导入后要用的存档名 */
    name: text("name"),
    /**
     * `open` 可收片 / `ready` 片齐可 commit / `committed` 已唯一建档 /
     * `cancelled` 用户取消 / `expired` 过期。commit 的完成权与正式建档在同一个
     * 事务里，成功后不删除本行：重试凭 `result` 返回同一结果（审阅 R17-4）。
     */
    status: text("status").notNull().default("open"),
    /** 清单声明的整包字节数；旧客户端可不传 */
    totalBytes: integer("total_bytes"),
    /** 清单声明的整包 sha256；旧客户端可不传 */
    archiveSha256: text("archive_sha256"),
    /** 每片声明的 sha256 数组，与 received 对位；用于幂等重传与整包校验 */
    chunkHashes: jsonb("chunk_hashes").notNull().default(sql`'[]'::jsonb`),
    /** 成功后的最终回执（saveId/turn/portraits/unmapped/format/warnings） */
    result: jsonb("result"),
    /** 成功后指向唯一新建的存档；批次删除也不影响重试回执 */
    committedSaveId: uuid("committed_save_id").references(() => save.id, { onDelete: "set null" }),
    committedAt: timestamp("committed_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("import_batch_user_idx").on(t.userId, t.updatedAt),
    check("import_batch_status_check", sql`${t.status} in ('open','ready','committed','cancelled','expired')`),
  ],
);

/**
 * 导出分片会话（审阅 R17-3）。
 *
 * 导出归档可能远大于平台单次响应上限（三张 1.6MB 图就是 6.5MB）。建会话时在
 * 一个 REPEATABLE READ 事务里把 `archive-v1` 原始字节整包写入本表，之后按
 * index 逐片返回；这样多片下载看到同一快照，不因中途上传/换图拼出混合包。
 *
 * 本表是**传输缓存**，不是世界权威：不参与 `loadDir`/引擎快照/撤销备份；
 * 过期或取消后清空 payload。TTL 由创建时惰性清理。
 */
export const exportSession = pgTable(
  "export_session",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => appUser.id, { onDelete: "cascade" }),
    saveId: uuid("save_id")
      .notNull()
      .references(() => save.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("ready"),
    archiveFormat: text("archive_format").notNull().default("archive-v1"),
    /** 整包 archive-v1 原始 JSON 字节；逐片只读切片，不重新序列化 */
    payload: bytea("payload").notNull(),
    totalBytes: integer("total_bytes").notNull(),
    chunkSize: integer("chunk_size").notNull(),
    chunkCount: integer("chunk_count").notNull(),
    archiveSha256: text("archive_sha256").notNull(),
    worldSha256: text("world_sha256").notNull(),
    /** 每片 sha256，客户端逐片校验 */
    chunkHashes: jsonb("chunk_hashes").notNull().default(sql`'[]'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  },
  (t) => [
    index("export_session_user_idx").on(t.userId, t.saveId, t.createdAt),
    index("export_session_expiry_idx").on(t.expiresAt),
    check("export_session_status_check", sql`${t.status} in ('ready','cancelled','expired')`),
  ],
);

// ── LLM 网关（SPEC §5.7）─────────────────────────────────────────
// 玩家自带 key：key 只以密文入库（§5.12），模型 ID 一律来自数据库，不在代码里写死。

export const provider = pgTable(
  "provider",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull().unique(),
    /** 通信协议。目前只有 openai-compatible（/v1/chat/completions 形状） */
    kind: text("kind").notNull().default("openai-compatible"),
    /**
     * 供应商品牌标识（SPEC §5.7「供应商品牌与通信协议分别记录」）：
     * `openai` / `deepseek` / `google` / `xai` / … ；自定义或老数据为空。
     * 见 `src/ai/presets.ts`。
     *
     * 为什么单独一列：`kind` 是协议（全是 openai-compatible），品牌是另一回事。
     * 把 Grok 写进 kind 是错的，而 `name` 是玩家可改的显示名且唯一，不能当品牌用。
     */
    preset: text("preset"),
    baseUrl: text("base_url").notNull(),
    /** AES-256-GCM 密文，形如 `v1:iv:tag:密文`；永不回传浏览器、永不写日志 */
    apiKeyEncrypted: text("api_key_encrypted"),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("provider_kind_check", sql`${t.kind} = 'openai-compatible'`)],
);

export const model = pgTable(
  "model",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    providerId: uuid("provider_id")
      .notNull()
      .references(() => provider.id, { onDelete: "cascade" }),
    /** 服务商侧的模型 ID，如 deepseek-chat */
    modelId: text("model_id").notNull(),
    label: text("label"),
    /** 能力标签：text / json_schema 等 */
    caps: jsonb("caps").notNull().default(sql`'{}'::jsonb`),
    contextLen: integer("context_len"),
    /** 历史预留字段：玩家自带 key 后不计美元费用（SPEC §5.7），当前不读写 */
    priceIn: numeric("price_in", { precision: 10, scale: 6 }),
    /** 历史预留字段：玩家自带 key 后不计美元费用（SPEC §5.7），当前不读写 */
    priceOut: numeric("price_out", { precision: 10, scale: 6 }),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("model_provider_model_key").on(t.providerId, t.modelId)],
);

export const taskRoute = pgTable("task_route", {
  /** parse / open_parse / report / npc_reply / npc_zou / piao / pihong / memory_summarize / roster_compile */
  taskKey: text("task_key").primaryKey(),
  primaryModelId: uuid("primary_model_id").references(() => model.id, { onDelete: "set null" }),
  fallbackModelId: uuid("fallback_model_id").references(() => model.id, { onDelete: "set null" }),
  /** 预留字段：模型任务级覆盖参数（SPEC §5.7），当前未启用 */
  params: jsonb("params").notNull().default(sql`'{}'::jsonb`),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// ── T07-P2 来源根占位（迁移 0015 · 方案 §2）────────────────────────────────
export const workflowSourceRoot = pgTable(
  "workflow_source_root",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => appUser.id, { onDelete: "cascade" }),
    saveId: uuid("save_id")
      .notNull()
      .references(() => save.id, { onDelete: "cascade" }),
    sourceKind: text("source_kind").notNull(),
    sourceKey: text("source_key").notNull(),
    sourceVersion: bigint("source_version", { mode: "number" }).notNull().default(1),
    sourceFingerprint: text("source_fingerprint").notNull(),
    sourceSnapshot: jsonb("source_snapshot").notNull().default(sql`'{}'::jsonb`),
    state: text("state").notNull().default("open"),
    currentWorkflowId: uuid("current_workflow_id"),
    latestWorkflowId: uuid("latest_workflow_id"),
    revisionCount: integer("revision_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "workflow_source_root_kind_check",
      sql`${t.sourceKind} in ('single_message','summon','meeting_resolution')`,
    ),
    check(
      "workflow_source_root_state_check",
      sql`${t.state} in ('open','rejected','withdrawn','voided','approved','executed','source_deleted','conflict_frozen')`,
    ),
    uniqueIndex("workflow_source_root_identity_unique").on(
      t.userId,
      t.saveId,
      t.sourceKind,
      t.sourceKey,
    ),
    index("workflow_source_root_save_idx").on(t.saveId),
  ],
);

// ── 治理工作流（T07 切片一 · 契约 §1.1）─────────────────────────────────
export const governanceWorkflow = pgTable(
  "governance_workflow",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    saveId: uuid("save_id")
      .notNull()
      .references(() => save.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => appUser.id, { onDelete: "cascade" }),
    sourceType: text("source_type").notNull(),
    sourceMessageId: uuid("source_message_id").references(() => message.id, { onDelete: "set null" }),
    /**
     * 召见成谕（T07 第三切片 P1）：来源会话与召见段；单条成谕可为空。
     * `source_mode` 区分主入口整段召见与次要单条入口。
     */
    conversationId: uuid("conversation_id").references(() => conversation.id, {
      onDelete: "set null",
    }),
    summonNo: integer("summon_no"),
    /** 整段召见消息链的确定性指纹；同一 conversation+summonNo 的消息集变化时随之变化。 */
    contextFingerprint: text("context_fingerprint"),
    /** single_message=单条气泡成谕（原 §4.9 方案 A）；summon=整段召见成谕 */
    sourceMode: text("source_mode").notNull().default("single_message"),
    intentType: text("intent_type").notNull().default("oral_edict"),
    title: text("title").notNull(),
    oracleText: text("oracle_text").notNull(),
    actionPayload: jsonb("action_payload").notNull().default(sql`'{}'::jsonb`),
    status: text("status").notNull().default("draft"),
    revision: integer("revision").notNull().default(1),
    /** 预留列：第二切片批准时写 */
    approvedPayloadFp: text("approved_payload_fp"),
    approvedOrgRevision: integer("approved_org_revision"),
    approvedBy: text("approved_by"),
    /** 预留列：第二切片执行提交时写 */
    executedVersion: bigint("executed_version", { mode: "number" }),
    executedLedgerKey: text("executed_ledger_key"),
    resolutionDraftId: uuid("resolution_draft_id").references(() => resolutionDraft.id, {
      onDelete: "set null",
    }),
    /** P2：来源根永久占位（0015）；legacy 回填后非 null。与迁移 0015 对齐用 no action（避免删档级联触发 restrict 误拒） */
    sourceRootId: uuid("source_root_id").references(() => workflowSourceRoot.id, {
      onDelete: "no action",
    }),
    /** 同源组内审计序号（created_at,id 序）；非 parent 证据 */
    revisionNo: integer("revision_no").notNull().default(1),
    parentWorkflowId: uuid("parent_workflow_id").references((): AnyPgColumn => governanceWorkflow.id, {
      onDelete: "no action",
    }),
    rootWorkflowId: uuid("root_workflow_id").references((): AnyPgColumn => governanceWorkflow.id, {
      onDelete: "no action",
    }),
    /** 1=legacy 切片；2=P2 新流转 */
    protocolVersion: integer("protocol_version").notNull().default(1),
    routeMode: text("route_mode"),
    /**
     * 修订边 inherit 证据：仅服务端事务内写入；客户端字面不可信。
     * 旧数据无 parent 链时保持 null。
     */
    parentInheritTrust: text("parent_inherit_trust"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("gov_workflow_source_type_check", sql`${t.sourceType} in ('chat', 'meeting')`),
    check(
      "gov_workflow_status_check",
      sql`${t.status} in ('draft', 'awaiting_review', 'approved', 'rejected', 'withdrawn', 'voided')`,
    ),
    check(
      "gov_workflow_source_mode_check",
      sql`${t.sourceMode} in ('single_message', 'summon', 'meeting_resolution')`,
    ),
    check(
      "gov_workflow_summon_context_check",
      sql`${t.sourceMode} in ('single_message', 'meeting_resolution') or (${t.summonNo} is not null and ${t.contextFingerprint} is not null)`,
    ),
    /** legacy 入口去重（R1：0015 保留至 P2 协议全量切换，见 0016 runbook） */
    uniqueIndex("gov_workflow_oral_decree_unique")
      .on(t.saveId, t.sourceMessageId, t.intentType)
      .where(sql`${t.sourceMessageId} is not null and ${t.status} <> 'withdrawn'`),
    uniqueIndex("gov_workflow_summon_unique")
      .on(t.saveId, t.conversationId, t.summonNo, t.intentType)
      .where(sql`${t.sourceMode} = 'summon' and ${t.status} <> 'withdrawn'`),
    uniqueIndex("gov_workflow_meeting_resolution_unique")
      .on(t.saveId, t.resolutionDraftId, t.intentType)
      .where(
        sql`${t.sourceMode} = 'meeting_resolution' and ${t.status} not in ('withdrawn','voided')`,
      ),
    check(
      "gov_workflow_route_mode_check",
      sql`${t.routeMode} is null or ${t.routeMode} in ('fast','drafter')`,
    ),
    check(
      "gov_workflow_parent_inherit_trust_check",
      sql`${t.parentInheritTrust} is null or ${t.parentInheritTrust} = 'explicit_revision'`,
    ),
    uniqueIndex("gov_workflow_source_root_revision_unique")
      .on(t.sourceRootId, t.revisionNo)
      .where(sql`${t.sourceRootId} is not null`),
    uniqueIndex("gov_workflow_parent_unique")
      .on(t.parentWorkflowId)
      .where(sql`${t.parentWorkflowId} is not null`),
    uniqueIndex("gov_workflow_p2_active_unique")
      .on(t.sourceRootId)
      .where(
        sql`${t.sourceRootId} is not null and ${t.protocolVersion} = 2 and ${t.status} not in ('rejected','withdrawn','voided')`,
      ),
    index("gov_workflow_conversation_idx").on(t.conversationId, t.summonNo),
    index("gov_workflow_save_status_idx").on(t.saveId, t.status),
    index("gov_workflow_user_save_idx").on(t.userId, t.saveId),
  ],
);

export type AppUserRow = typeof appUser.$inferSelect;
export type SaveRow = typeof save.$inferSelect;
export type WorldStateRow = typeof worldState.$inferSelect;
export type EventLogRow = typeof eventLog.$inferSelect;
export type GovernanceWorkflowRow = typeof governanceWorkflow.$inferSelect;
export type NewGovernanceWorkflow = typeof governanceWorkflow.$inferInsert;
export type ResolutionDraftRow = typeof resolutionDraft.$inferSelect;
