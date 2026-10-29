-- 立绘身份规范化 + 归档分片/导出会话（审阅 R17-3 / R17-4 / R17-5）
--
-- 本迁移**可以重复执行**：0008 尚未随 #17 进入 master/生产，但可能有副本已成功
-- 跑过旧版 0008（无冲突库），也可能停在 0007（含冲突库）。因此所有加列/加索引
-- 都写成 IF NOT EXISTS，回填只处理 character_id 仍为空的行。
--
-- 冲突保全：不删任何 portrait 行、不删任何 save_file 字节。同一
-- (save_id, character_id, outfit, expression, state) 的多行里，按
--   2:3 合法 → 手动选中 → 选中 → created_at 最早 → id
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
-- 只在 duplicate_of IS NULL 的行上做，所以重复执行不会重复标记。
WITH ranked AS (
	SELECT id, save_id, character_id, outfit, expression, state,
		row_number() OVER w AS rn,
		first_value(id) OVER w AS canonical_id,
		bool_or(selected) OVER w AS any_selected,
		bool_or(selected AND source = 'manual') OVER w AS any_manual
	FROM "portrait"
	WHERE "duplicate_of" IS NULL
	WINDOW w AS (
		PARTITION BY save_id, character_id, outfit, expression, state
		ORDER BY (width * 3 = height * 2) DESC,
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
CREATE UNIQUE INDEX IF NOT EXISTS "portrait_save_character_combo_active_key" ON "portrait" USING btree ("save_id","character_id","outfit","expression","state") WHERE "portrait"."status" = 'active';
--> statement-breakpoint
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
