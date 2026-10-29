/**
 * 立绘身份重算的共用逻辑（审阅 R17-7）。
 *
 * 三方共用同一份“保留行排序 + 差异报告”：
 * - `drizzle/0008_ancient_thunderbird.sql` 里的 SQL（以 `portrait-identity:recompute`
 *   标记块的形式提供，本文件按标记原文取出，供修复脚本 `--apply` 复用）；
 * - `scripts/preflight-portrait-identity.ts`（只读预演，迁移前/迁移后都能跑）；
 * - `scripts/repair-portrait-identity.ts`（已跑过旧 0008 的隔离副本重算/恢复）。
 *
 * 为什么要有本文件：排序规则只许写一份可靠的 SQL（0008），但预演必须是只读的，
 * 不能靠“跑一遍再回滚”。所以 TS 端按**完全相同的排序键**从 SELECT 出来的行算出
 * 目标状态，与当前状态逐字段比对；`tests/migration-portrait-ratio.test.ts` 用
 * PGlite 真跑迁移/重算 SQL，验证 TS 预演和 SQL 结果一致。
 *
 * 比例判据本身来自 `src/lib/portrait/core.ts:isPortraitRatio`（2% 相对容差），
 * 0008 的 `portrait_ratio_ok()` 与之逐点一致。
 */

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { isPortraitRatio } from "../src/lib/portrait/core";

/** 0008 里重算块的开/闭标记。改标记就是改契约，脚本与测试都会报错。 */
export const RECOMPUTE_BEGIN = "-- portrait-identity:recompute:begin";
export const RECOMPUTE_END = "-- portrait-identity:recompute:end";

/** 0008 迁移文件路径（从本文件位置推，不依赖 cwd）。 */
export const RECOMPUTE_MIGRATION_FILE = fileURLToPath(
  new URL("../drizzle/0008_ancient_thunderbird.sql", import.meta.url),
);

/**
 * 从 0008 的 SQL 文本里取出重算块，按 drizzle 的 statement-breakpoint 切成单条语句。
 *
 * 迁移照常整份执行；修复脚本 `--apply` 只执行这一段，保证“迁移时怎么算，
 * 修复时就怎么算”，不在脚本里另写一份排序 SQL。
 */
export function readRecomputeStatements(sqlText: string): string[] {
  const chunks = sqlText.split("--> statement-breakpoint");
  const start = chunks.findIndex((chunk) => chunk.includes(RECOMPUTE_BEGIN));
  const end = chunks.findIndex((chunk) => chunk.includes(RECOMPUTE_END));
  if (start < 0 || end < 0 || end < start) {
    throw new Error(
      `0008 迁移里找不到重算标记块（${RECOMPUTE_BEGIN} / ${RECOMPUTE_END}），`
      + "修复脚本拒绝猜 SQL。",
    );
  }
  const statements = chunks
    .slice(start, end + 1)
    .map((chunk) =>
      chunk
        .split("\n")
        .filter((line) => !line.includes(RECOMPUTE_BEGIN) && !line.includes(RECOMPUTE_END))
        .join("\n")
        .trim(),
    )
    .filter((statement) => statement.length > 0);
  if (statements.length === 0) throw new Error("0008 重算标记块是空的，修复脚本拒绝执行。");
  return statements;
}

/** 读仓库里的 0008 并取出重算语句（修复脚本用）。 */
export async function loadRecomputeStatements(): Promise<string[]> {
  return readRecomputeStatements(await readFile(RECOMPUTE_MIGRATION_FILE, "utf8"));
}

/**
 * 修复脚本/预检共用的只读 SELECT（只适用于已跑过 0008、有 status 列的库）。
 *
 * `created_at_micros` 用微秒整数文本排序，避免退到 JS 毫秒精度后两条同日同时刻
 * 的行排序与 SQL 不一致（SQL 里 `created_at` 是 timestamptz，精确到微秒）。
 */
export const PORTRAIT_IDENTITY_SELECT = `
	SELECT p.id, p.save_id, p.character_id, p.character_key,
		p.outfit, p.expression, p.state, p.path, p.width, p.height,
		p.selected, p.source,
		(extract(epoch from p.created_at) * 1000000)::bigint::text AS created_at_micros,
		p.created_at::text AS created_at_text,
		p.status, p.duplicate_of, p.duplicate_reason,
		sf.size, sf.sha256
	FROM "portrait" p
	LEFT JOIN "save_file" sf ON sf."save_id" = p."save_id" AND sf."path" = p."path"
	ORDER BY p.save_id, p.character_id, p.outfit, p.expression, p.state, p.id
`;

/**
 * 停在 0008 之前的库（0007）的只读 SELECT：character_id 现场按 world.org_ext 映射，
 * 与 0008 的回填表达式一致；status/duplicate_of 按“新列默认 active/空”处理。
 */
export const PORTRAIT_IDENTITY_PRE_MIGRATION_SELECT = `
	SELECT p.id, p.save_id,
		coalesce((
			SELECT c ->> 'id'
			FROM jsonb_array_elements((convert_from(sf_world."content", 'UTF8')::jsonb -> 'org_ext') -> 'characters') AS c
			WHERE c ->> 'id' = p."character_key" OR c ->> 'engineName' = p."character_key"
			LIMIT 1
		), p."character_key") AS character_id,
		p."character_key", p."outfit", p."expression", p."state", p."path", p."width", p."height",
		p."selected", p."source",
		(extract(epoch FROM p."created_at") * 1000000)::bigint::text AS created_at_micros,
		p."created_at"::text AS created_at_text,
		'active'::text AS status, null::uuid AS duplicate_of, null::text AS duplicate_reason,
		sf."size", sf."sha256"
	FROM "portrait" p
	LEFT JOIN "save_file" sf ON sf."save_id" = p."save_id" AND sf."path" = p."path"
	LEFT JOIN LATERAL (
		SELECT "content" FROM "save_file"
		WHERE "save_id" = p."save_id" AND "path" = 'world.json'
		LIMIT 1
	) sf_world ON TRUE
	ORDER BY p."save_id", character_id, p."outfit", p."expression", p."state", p."id"
`;

/** 数据库里取出来的一行（修复脚本的 SELECT 形状；预检也会复用 mapper）。 */
export interface PortraitIdentityDbRow {
	id: string;
	save_id: string;
	character_id: string;
	character_key: string;
	outfit: string;
	expression: string;
	state: string;
	path: string;
	width: number | string;
	height: number | string;
	selected: boolean | string;
	source: string;
	created_at_micros: string | number | bigint;
	created_at_text: string;
	status: string | null;
	duplicate_of: string | null;
	duplicate_reason: string | null;
	size?: number | string | null;
	sha256?: string | null;
	/** 供 drizzle `db.execute<T>` 的 Record 约束使用（原始行仍按上列字段读） */
	[key: string]: unknown;
}

/** 预演/重算用的规范化行。 */
export interface PortraitIdentityRow {
	id: string;
	saveId: string;
	characterId: string;
	characterKey: string;
	outfit: string;
	expression: string;
	state: string;
	path: string;
	width: number;
	height: number;
	selected: boolean;
	source: string;
	/** created_at 的微秒时间戳（十进制文本，排序用） */
	createdAtMicros: string;
	/** created_at 原文（报告展示用） */
	createdAtText: string;
	status: "active" | "duplicate";
	duplicateOf: string | null;
	duplicateReason: string | null;
	/** save_file 字节数（可缺省；报告用） */
	size?: number | null;
	sha256?: string | null;
}

export function mapPortraitIdentityRow(row: PortraitIdentityDbRow): PortraitIdentityRow {
	return {
		id: row.id,
		saveId: row.save_id,
		characterId: row.character_id,
		characterKey: row.character_key,
		outfit: row.outfit,
		expression: row.expression,
		state: row.state,
		path: row.path,
		width: Number(row.width),
		height: Number(row.height),
		selected: row.selected === true || row.selected === "t" || row.selected === "true",
		source: row.source,
		createdAtMicros: String(row.created_at_micros),
		createdAtText: row.created_at_text,
		status: row.status === "duplicate" ? "duplicate" : "active",
		duplicateOf: row.duplicate_of ?? null,
		duplicateReason: row.duplicate_reason ?? null,
		size: row.size === undefined || row.size === null ? null : Number(row.size),
		sha256: row.sha256 ?? null,
	};
}

export function mapPortraitIdentityRows(rows: PortraitIdentityDbRow[]): PortraitIdentityRow[] {
	return rows.map(mapPortraitIdentityRow);
}

export type PortraitIdentityField =
	| "status"
	| "duplicate_of"
	| "selected"
	| "source"
	| "duplicate_reason";

export interface PortraitIdentityChange {
	field: PortraitIdentityField;
	from: unknown;
	to: unknown;
}

export interface PortraitIdentityRowPlan {
	row: PortraitIdentityRow;
	ratioOk: boolean;
	targetStatus: "active" | "duplicate";
	targetDuplicateOf: string | null;
	targetSelected: boolean;
	targetSource: string;
	targetDuplicateReason: string | null;
	changes: PortraitIdentityChange[];
	/** 当前是 duplicate、重算后会变回 active（旧 0008 错标/保留行被删） */
	willRestore: boolean;
	/** 当前是 active、重算后会标成 duplicate */
	willMarkDuplicate: boolean;
}

export interface PortraitIdentityGroupPlan {
	key: string;
	saveId: string;
	characterId: string;
	labels: { outfit: string; expression: string; state: string };
	/** 组内排序后的行（第一行就是拟保留行） */
	rows: PortraitIdentityRowPlan[];
	canonical: PortraitIdentityRowPlan;
	restores: PortraitIdentityRowPlan[];
	demotes: PortraitIdentityRowPlan[];
	/** 组内原本有别的行 selected，重算后选择转移到保留行 */
	selectionTransferred: boolean;
}

export interface PortraitIdentityPlan {
	/** 库是否已跑过 0008（pre 模式下 status 一律按 active 看待） */
	mode: "pre-migration" | "post-migration";
	totalRows: number;
	/** 同一组合有 >1 行的组数（含已经正确标记的历史重复组） */
	duplicateGroups: number;
	/** 需要重算的组（当前状态与目标状态有差异） */
	groups: PortraitIdentityGroupPlan[];
	changeRows: number;
	restoreRows: number;
	demoteRows: number;
	selectionMoves: number;
}

/** 与 0008 窗口 ORDER BY 一一对应：比例合法 → 手动选中 → 选中 → 最早 → id。 */
function comparePortraitRows(a: PortraitIdentityRow, b: PortraitIdentityRow): number {
	const ratioA = isPortraitRatio(a) ? 1 : 0;
	const ratioB = isPortraitRatio(b) ? 1 : 0;
	if (ratioA !== ratioB) return ratioB - ratioA;
	const manualA = a.selected && a.source === "manual" ? 1 : 0;
	const manualB = b.selected && b.source === "manual" ? 1 : 0;
	if (manualA !== manualB) return manualB - manualA;
	if (a.selected !== b.selected) return a.selected ? -1 : 1;
	const timeDiff = compareMicros(a.createdAtMicros, b.createdAtMicros);
	if (timeDiff !== 0) return timeDiff;
	return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function compareMicros(a: string, b: string): number {
	try {
		const left = BigInt(a);
		const right = BigInt(b);
		return left < right ? -1 : left > right ? 1 : 0;
	} catch {
		// 万一驱动把时间戳给了非整数文本，退回字典序，至少保持确定性
		return a < b ? -1 : a > b ? 1 : 0;
	}
}

function fieldChange(
	field: PortraitIdentityField,
	before: unknown,
	after: unknown,
): PortraitIdentityChange | null {
	if (before === after) return null;
	return { field, from: before, to: after };
}

/**
 * 按 0008 的规则算出每组的拟保留行与目标状态，并与当前状态比对。
 *
 * `mode = "pre-migration"`：库还停在 0007，没有 status 列，所有行都按 active 看待
 * （0008 会给新列默认 active），所以“同组合多行”必然被报成需要标记。
 * `mode = "post-migration"`：库已跑过 0008，只有与目标不一致的行才进 `groups`，
 * 因此正确的历史重复组不会被误报，而旧 0008 的错标行会出现在 `restores` 里。
 */
export function planPortraitIdentity(
	rows: PortraitIdentityRow[],
	options: { mode?: "pre-migration" | "post-migration" } = {},
): PortraitIdentityPlan {
	const mode = options.mode ?? "post-migration";
	const grouped = new Map<string, PortraitIdentityRow[]>();
	for (const row of rows) {
		const key = JSON.stringify([row.saveId, row.characterId, row.outfit, row.expression, row.state]);
		const list = grouped.get(key);
		if (list) list.push(row);
		else grouped.set(key, [row]);
	}

	const groups: PortraitIdentityGroupPlan[] = [];
	let duplicateGroups = 0;
	for (const [key, list] of grouped) {
		if (list.length > 1) duplicateGroups += 1;
		const sorted = [...list].sort(comparePortraitRows);
		const canonical = sorted[0]!;
		const anySelected = sorted.some((row) => row.selected);
		const anyManualSelected = sorted.some((row) => row.selected && row.source === "manual");

		const plannedRows: PortraitIdentityRowPlan[] = sorted.map((row) => {
			const isCanonical = row.id === canonical.id;
			const targetStatus: "active" | "duplicate" = isCanonical ? "active" : "duplicate";
			const targetDuplicateOf = isCanonical ? null : canonical.id;
			const targetSelected = isCanonical ? anySelected : false;
			const targetSource = isCanonical && anyManualSelected ? "manual" : row.source;
			const targetDuplicateReason = isCanonical ? null : "R17-5:same_combo";
			const changes = [
				fieldChange("status", row.status, targetStatus),
				fieldChange("duplicate_of", row.duplicateOf, targetDuplicateOf),
				fieldChange("selected", row.selected, targetSelected),
				fieldChange("source", row.source, targetSource),
				fieldChange("duplicate_reason", row.duplicateReason, targetDuplicateReason),
			].filter((change): change is PortraitIdentityChange => change !== null);
			return {
				row,
				ratioOk: isPortraitRatio(row),
				targetStatus,
				targetDuplicateOf,
				targetSelected,
				targetSource,
				targetDuplicateReason,
				changes,
				willRestore: row.status === "duplicate" && targetStatus === "active",
				willMarkDuplicate: row.status === "active" && targetStatus === "duplicate",
			};
		});

		const changed = plannedRows.some((planned) => planned.changes.length > 0);
		if (!changed) continue;
		const canonicalPlan = plannedRows.find((planned) => planned.row.id === canonical.id)!;
		groups.push({
			key,
			saveId: canonical.saveId,
			characterId: canonical.characterId,
			labels: { outfit: canonical.outfit, expression: canonical.expression, state: canonical.state },
			rows: plannedRows,
			canonical: canonicalPlan,
			restores: plannedRows.filter((planned) => planned.willRestore),
			demotes: plannedRows.filter((planned) => planned.willMarkDuplicate),
			selectionTransferred: anySelected && !canonical.selected,
		});
	}

	groups.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	return {
		mode,
		totalRows: rows.length,
		duplicateGroups,
		groups,
		changeRows: groups.reduce((count, group) => count + group.rows.filter((row) => row.changes.length > 0).length, 0),
		restoreRows: groups.reduce((count, group) => count + group.restores.length, 0),
		demoteRows: groups.reduce((count, group) => count + group.demotes.length, 0),
		selectionMoves: groups.filter((group) => group.selectionTransferred).length,
	};
}

/** 人类可读的一行差异（预检/修复脚本共用）。 */
export function describePortraitIdentityChange(change: PortraitIdentityChange): string {
	const value = (input: unknown): string => (input === null ? "null" : String(input));
	return `${change.field}: ${value(change.from)} → ${value(change.to)}`;
}

/** 预检/修复脚本共用的一份 JSON 友好报告（--json 用；控制台另有更细的打印）。 */
export function rowPlanReport(planned: PortraitIdentityRowPlan) {
	const row = planned.row;
	return {
		id: row.id,
		characterKey: row.characterKey,
		path: row.path,
		width: row.width,
		height: row.height,
		ratioOk: planned.ratioOk,
		size: row.size ?? null,
		sha256: row.sha256 ?? null,
		selected: row.selected,
		source: row.source,
		createdAt: row.createdAtText,
		currentStatus: row.status,
		currentDuplicateOf: row.duplicateOf,
		targetStatus: planned.targetStatus,
		targetDuplicateOf: planned.targetDuplicateOf,
		targetSelected: planned.targetSelected,
		willRestore: planned.willRestore,
		willMarkDuplicate: planned.willMarkDuplicate,
		changes: planned.changes.map(describePortraitIdentityChange),
	};
}

export function planPortraitIdentityReport(plan: PortraitIdentityPlan) {
	return {
		totalRows: plan.totalRows,
		duplicateGroups: plan.duplicateGroups,
		conflictGroups: plan.groups.length,
		conflictRows: plan.changeRows,
		/** 旧 0008 错标/保留行被删后待恢复的行数（将变回 active） */
		restoreRows: plan.restoreRows,
		/** 将被标成 duplicate 的当前 active 行数 */
		demoteRows: plan.demoteRows,
		selectionMoves: plan.selectionMoves,
		groups: plan.groups.map((group) => ({
			key: group.key,
			saveId: group.saveId,
			characterId: group.characterId,
			labels: group.labels,
			canonical: rowPlanReport(group.canonical),
			duplicates: group.rows
				.filter((planned) => planned.targetStatus === "duplicate")
				.map(rowPlanReport),
			restores: group.restores.map(rowPlanReport),
			demotes: group.demotes.map(rowPlanReport),
			selectionPlan: group.canonical.targetSelected
				? `selected -> ${group.canonical.row.id}${group.selectionTransferred ? "（从旧行转移）" : "（保持）"}`
				: "无选中，保持未选中",
		})),
	};
}
