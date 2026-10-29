-- 立绘身份规范化 + 归档分片/导出会话（审阅 R17-3 / R17-4 / R17-5 / R17-7）
--
-- 本迁移**可以重复执行**：0008 尚未随 #17 进入 master/生产，但可能有副本已成功
-- 跑过旧版 0008（无冲突库/冲突库），也可能停在 0007（含冲突库）。因此所有加列/
-- 加索引都写成 IF NOT EXISTS，回填只处理 character_id 仍为空的行；冲突重算块
-- 统计全部行并“先删/后建”部分唯一索引，所以重跑幂等，也能把旧 0008 按精确 2:3
-- 错标成 duplicate 的合法图恢复为 active（见 R17-7 的 portrait_ratio_ok）。
--
-- 冲突保全：不删任何 portrait 行、不删任何 save_file 字节。同一
-- (save_id, character_id, outfit, expression, state) 的多行里，按
--   比例合法（2% 相对容差，边界含等号）→ 手动选中 → 选中 → created_at 最早 → id
-- 选一行 active，其余标 duplicate 并写 duplicate_of / duplicate_reason；
-- 当前选择转移到保留行。唯一性只约束 active 行（部分唯一索引）。

CREATE TABLE IF NOT EXISTS "import_batch" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"total_chunks" integer NOT NULL,
	"payload" "bytea" NOT NULL,
	"received" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"name" text,
	"status" text DEFAULT 'open' NOT NULL,
	"total_bytes" integer,
	"archive_sha256" text,
	"chunk_hashes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"result" jsonb,
	"committed_save_id" uuid,
	"committed_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "import_batch" ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'open' NOT NULL;
--> statement-breakpoint
ALTER TABLE "import_batch" ADD COLUMN IF NOT EXISTS "total_bytes" integer;
--> statement-breakpoint
ALTER TABLE "import_batch" ADD COLUMN IF NOT EXISTS "archive_sha256" text;
--> statement-breakpoint
ALTER TABLE "import_batch" ADD COLUMN IF NOT EXISTS "chunk_hashes" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE "import_batch" ADD COLUMN IF NOT EXISTS "result" jsonb;
--> statement-breakpoint
ALTER TABLE "import_batch" ADD COLUMN IF NOT EXISTS "committed_save_id" uuid;
--> statement-breakpoint
ALTER TABLE "import_batch" ADD COLUMN IF NOT EXISTS "committed_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "import_batch" ADD COLUMN IF NOT EXISTS "last_error" text;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "export_session" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"save_id" uuid NOT NULL,
	"status" text DEFAULT 'ready' NOT NULL,
	"archive_format" text DEFAULT 'archive-v1' NOT NULL,
	"payload" "bytea" NOT NULL,
	"total_bytes" integer NOT NULL,
	"chunk_size" integer NOT NULL,
	"chunk_count" integer NOT NULL,
	"archive_sha256" text NOT NULL,
	"world_sha256" text NOT NULL,
	"chunk_hashes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"cancelled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "export_session_user_idx" ON "export_session" USING btree ("user_id","save_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "export_session_expiry_idx" ON "export_session" USING btree ("expires_at");
--> statement-breakpoint
ALTER TABLE "portrait" ADD COLUMN IF NOT EXISTS "character_id" text;
--> statement-breakpoint
ALTER TABLE "portrait" ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'active' NOT NULL;
--> statement-breakpoint
ALTER TABLE "portrait" ADD COLUMN IF NOT EXISTS "duplicate_of" uuid;
--> statement-breakpoint
ALTER TABLE "portrait" ADD COLUMN IF NOT EXISTS "duplicate_reason" text;
--> statement-breakpoint
-- 回填：只处理仍为空的行；规则与 identityResolver 完全一致。
UPDATE "portrait" AS p
SET "character_id" = COALESCE(mapped.stable_id, p."character_key")
FROM (
	SELECT
		p2."id" AS portrait_id,
		(
			SELECT c ->> 'id'
			FROM jsonb_array_elements(w."ext" -> 'characters') AS c
			WHERE c ->> 'id' = p2."character_key" OR c ->> 'engineName' = p2."character_key"
			LIMIT 1
		) AS stable_id
	FROM "portrait" AS p2
	LEFT JOIN LATERAL (
		SELECT (convert_from(sf."content", 'UTF8')::jsonb -> 'org_ext') AS "ext"
		FROM "save_file" AS sf
		WHERE sf."save_id" = p2."save_id" AND sf."path" = 'world.json'
		LIMIT 1
	) AS w ON TRUE
) AS mapped
WHERE mapped.portrait_id = p."id" AND p."character_id" IS NULL;
--> statement-breakpoint
UPDATE "portrait" SET "character_id" = "character_key" WHERE "character_id" IS NULL;
--> statement-breakpoint
-- 冲突组内排序：一次完成“选保留行 + 转移选择 + 标记重复”。
-- 在重算块里统计**全部行**（先删/后建部分唯一索引），所以重复执行幂等，
-- 并且能把旧 0008 错标成 duplicate 的合法图重新算回 active（审阅 R17-7）。

-- portrait-identity:recompute:begin
--
-- 比例判据（审阅 R17-7）：迁移、应用、只读预演共用同一语义。
-- 应用端是 src/lib/portrait/core.ts:isPortraitRatio：宽高为正，且
--   |w/h − 2/3| / (2/3) ≤ 0.02（0.02 = 1/50，边界含等号）。
-- 直接写 numeric 除法在恰好 2% 的边界上会因十进制截断偏向一侧
-- （204×300 曾判 false、196×300 曾判 true，而应用端这两行都合规），所以这里用
-- 代数等价的整数式：50·|3w − 2h| ≤ 2h ⇔ 25·|3w − 2h| ≤ h。
-- 排序只用这个函数，不再写只认精确 2:3 的乘法等式（旧 0008 的写法）。
CREATE OR REPLACE FUNCTION portrait_ratio_ok(width numeric, height numeric) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
	SELECT CASE
		WHEN $1 > 0 AND $2 > 0 THEN 25::numeric * abs(3::numeric * $1 - 2::numeric * $2) <= $2
		ELSE false
	END;
$$;
--> statement-breakpoint
-- 同一 (save_id, character_id, outfit, expression, state) 组内重算：
-- 比例合法 → 手动选中 → 选中 → 最早 → id，选一行 active，其余标 duplicate。
-- 旧版只处理 duplicate_of IS NULL 的行，错标行永远回不来；现在统计本组全部行。
-- 重算中间态会有 0 个/多个 active 行，所以先删部分唯一索引、算完再建回；
-- 这段标记块被 scripts/repair-portrait-identity.ts 原样复用（--apply 时执行），
-- 不允许在别处再手写一份排序 SQL。
DROP INDEX IF EXISTS "portrait_save_character_combo_active_key";
--> statement-breakpoint
WITH ranked AS (
	SELECT id, save_id, character_id, outfit, expression, state,
		row_number() OVER w AS rn,
		first_value(id) OVER w AS canonical_id,
		bool_or(selected) OVER w AS any_selected,
		bool_or(selected AND source = 'manual') OVER w AS any_manual
	FROM "portrait"
	WINDOW w AS (
		PARTITION BY save_id, character_id, outfit, expression, state
		ORDER BY portrait_ratio_ok(width, height) DESC,
			(selected AND source = 'manual') DESC,
			selected DESC, created_at ASC, id ASC
		ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
	)
), canon AS (
	SELECT DISTINCT canonical_id, any_selected, any_manual FROM ranked
)
UPDATE "portrait" p SET
	"selected" = CASE WHEN p.id = c.canonical_id AND c.any_selected THEN true ELSE false END,
	"source" = CASE WHEN p.id = c.canonical_id AND c.any_manual THEN 'manual' ELSE p.source END,
	"status" = CASE WHEN r.rn = 1 THEN 'active' ELSE 'duplicate' END,
	"duplicate_of" = CASE WHEN r.rn = 1 THEN NULL ELSE r.canonical_id END,
	"duplicate_reason" = CASE WHEN r.rn = 1 THEN NULL ELSE 'R17-5:same_combo' END
FROM ranked r JOIN canon c ON c.canonical_id = r.canonical_id
WHERE p.id = r.id;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "portrait_save_character_combo_active_key" ON "portrait" USING btree ("save_id","character_id","outfit","expression","state") WHERE "portrait"."status" = 'active';
-- portrait-identity:recompute:end
--> statement-breakpoint
ALTER TABLE "portrait" ALTER COLUMN "character_id" SET NOT NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION portrait_character_id_default() RETURNS trigger AS $$
BEGIN
	IF NEW."character_id" IS NULL THEN
		NEW."character_id" := NEW."character_key";
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS portrait_character_id_default_trg ON "portrait";
--> statement-breakpoint
CREATE TRIGGER portrait_character_id_default_trg
	BEFORE INSERT ON "portrait"
	FOR EACH ROW EXECUTE FUNCTION portrait_character_id_default();
--> statement-breakpoint
ALTER TABLE "portrait" DROP CONSTRAINT IF EXISTS "portrait_save_character_combo_key";
--> statement-breakpoint
DROP INDEX IF EXISTS "portrait_save_character_idx";
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "portrait_save_character_idx" ON "portrait" USING btree ("save_id","character_id");
--> statement-breakpoint
-- 部分唯一索引在重算块里随“先删/后建”一并创建，见 portrait-identity:recompute 标记块。
CREATE INDEX IF NOT EXISTS "portrait_duplicate_idx" ON "portrait" USING btree ("save_id","duplicate_of") WHERE "portrait"."duplicate_of" is not null;
--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'portrait_duplicate_of_portrait_id_fk') THEN
		ALTER TABLE "portrait" ADD CONSTRAINT "portrait_duplicate_of_portrait_id_fk"
			FOREIGN KEY ("duplicate_of") REFERENCES "public"."portrait"("id") ON DELETE set null ON UPDATE no action;
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'portrait_status_check') THEN
		ALTER TABLE "portrait" ADD CONSTRAINT "portrait_status_check" CHECK ("status" in ('active','duplicate'));
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_batch_status_check') THEN
		ALTER TABLE "import_batch" ADD CONSTRAINT "import_batch_status_check" CHECK ("status" in ('open','ready','committed','cancelled','expired'));
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_batch_user_id_app_user_id_fk') THEN
		ALTER TABLE "import_batch" ADD CONSTRAINT "import_batch_user_id_app_user_id_fk"
			FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_batch_committed_save_id_save_id_fk') THEN
		ALTER TABLE "import_batch" ADD CONSTRAINT "import_batch_committed_save_id_save_id_fk"
			FOREIGN KEY ("committed_save_id") REFERENCES "public"."save"("id") ON DELETE set null ON UPDATE no action;
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'export_session_status_check') THEN
		ALTER TABLE "export_session" ADD CONSTRAINT "export_session_status_check" CHECK ("status" in ('ready','cancelled','expired'));
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'export_session_user_id_app_user_id_fk') THEN
		ALTER TABLE "export_session" ADD CONSTRAINT "export_session_user_id_app_user_id_fk"
			FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'export_session_save_id_save_id_fk') THEN
		ALTER TABLE "export_session" ADD CONSTRAINT "export_session_save_id_save_id_fk"
			FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "import_batch_user_idx" ON "import_batch" USING btree ("user_id","updated_at");
