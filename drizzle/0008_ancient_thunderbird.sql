-- 立绘身份规范化 + 归档分片暂存（审阅 R17-1 / R17-2）
--
-- 两件事：
--
-- 1. `portrait.character_id`：规范化身份，唯一性改以它为准。
--    同一人物可能同时有「姓名写法」的旧行（启用 org_ext 之前上传）与
--    「稳定 ID 写法」的新行；唯一约束建在 `character_key` 上时，换个写法就能
--    重复存同一「服装×表情×状态」。
--
-- 2. `import_batch`：归档导入的分片暂存。两张合法立绘导出的归档就超过入口上限
--    （平台请求体 4.5MB 是硬的），所以导入改成分片传、服务端拼回原始字节。
--
-- 回填策略（**不猜**）：
--   用每份存档当时的 `world.org_ext.characters` 把 `character_key` 映射到稳定 ID。
--   映射不上的（旧档没有扩展、或该人物已不在名册）**保留原写法**——
--   那正是旧档的规范化结果（姓名即身份），与 `resolveCharacterKey` 同一规则。

CREATE TABLE "import_batch" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"total_chunks" integer NOT NULL,
	"payload" "bytea" NOT NULL,
	"received" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint

-- 先加可空列，回填后再收紧（直接 NOT NULL 会让已有行失败）
ALTER TABLE "portrait" ADD COLUMN "character_id" text;
--> statement-breakpoint

-- 回填：把 character_key 按该存档 org_ext 里的（稳定 ID ↔ 引擎姓名）映射规范化。
-- jsonb_array_elements 逐个人物展开；用 coalesce 保证映射不上时保留原写法。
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
WHERE mapped.portrait_id = p."id";
--> statement-breakpoint

-- 回填完再收紧
ALTER TABLE "portrait" ALTER COLUMN "character_id" SET NOT NULL;
--> statement-breakpoint

-- 兜底：任何**不带 character_id** 的插入（旧代码路径、或直接构造的旧形行）
-- 自动退回「原始写法即身份」。这不是放弃规范化——规范化在应用层做；
-- 这条只是保证**不存在** character_id 为空的行走进去，
-- 并且让「旧形行」也能被同一条别名匹配规则识别出来。
CREATE OR REPLACE FUNCTION portrait_character_id_default() RETURNS trigger AS $$
BEGIN
	IF NEW."character_id" IS NULL THEN
		NEW."character_id" := NEW."character_key";
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER portrait_character_id_default_trg
	BEFORE INSERT ON "portrait"
	FOR EACH ROW EXECUTE FUNCTION portrait_character_id_default();
--> statement-breakpoint

-- 换成按规范化身份的唯一性
ALTER TABLE "portrait" DROP CONSTRAINT IF EXISTS "portrait_save_character_combo_key";
--> statement-breakpoint
DROP INDEX IF EXISTS "portrait_save_character_idx";
--> statement-breakpoint
ALTER TABLE "import_batch" ADD CONSTRAINT "import_batch_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "import_batch_user_idx" ON "import_batch" USING btree ("user_id","updated_at");
--> statement-breakpoint
CREATE INDEX "portrait_save_character_idx" ON "portrait" USING btree ("save_id","character_id");
--> statement-breakpoint
ALTER TABLE "portrait" ADD CONSTRAINT "portrait_save_character_combo_key" UNIQUE("save_id","character_id","outfit","expression","state");
