CREATE TABLE "state_delta_v2_chunk" (
	"session_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"direction" text NOT NULL,
	"chunk_index" integer NOT NULL,
	"body" "bytea" NOT NULL,
	"byte_length" integer NOT NULL,
	"sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "state_delta_v2_chunk_session_id_generation_direction_chunk_index_pk" PRIMARY KEY("session_id","generation","direction","chunk_index"),
	CONSTRAINT "state_delta_v2_chunk_generation_check" CHECK ("state_delta_v2_chunk"."generation" > 0),
	CONSTRAINT "state_delta_v2_chunk_direction_check" CHECK ("state_delta_v2_chunk"."direction" in ('input','output')),
	CONSTRAINT "state_delta_v2_chunk_index_check" CHECK ("state_delta_v2_chunk"."chunk_index" >= 0 and "state_delta_v2_chunk"."chunk_index" < 43),
	CONSTRAINT "state_delta_v2_chunk_length_check" CHECK ("state_delta_v2_chunk"."byte_length" >= 0 and "state_delta_v2_chunk"."byte_length" <= 1572864 and octet_length("state_delta_v2_chunk"."body") = "state_delta_v2_chunk"."byte_length"),
	CONSTRAINT "state_delta_v2_chunk_sha_check" CHECK ("state_delta_v2_chunk"."sha256" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE TABLE "state_delta_v2_quota" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"reserved_bytes" bigint DEFAULT 0 NOT NULL,
	"row_count" smallint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "state_delta_v2_quota_singleton_check" CHECK ("state_delta_v2_quota"."id" = 1),
	CONSTRAINT "state_delta_v2_quota_bytes_check" CHECK ("state_delta_v2_quota"."reserved_bytes" >= 0 and "state_delta_v2_quota"."reserved_bytes" <= 268435456),
	CONSTRAINT "state_delta_v2_quota_rows_check" CHECK ("state_delta_v2_quota"."row_count" >= 0 and "state_delta_v2_quota"."row_count" <= 128)
);
--> statement-breakpoint
CREATE TABLE "state_delta_v2_session" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"save_id" uuid NOT NULL,
	"request_key" uuid NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'prepared' NOT NULL,
	"artifact_id" text NOT NULL,
	"sealed_version" text NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"input_manifest_sha256" text NOT NULL,
	"full_directory_sha256" text NOT NULL,
	"attempt_count" smallint DEFAULT 1 NOT NULL,
	"retryable" boolean DEFAULT false NOT NULL,
	"result_summary" jsonb,
	"reserved_bytes" bigint DEFAULT 134217728 NOT NULL,
	"logical_bytes" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "state_delta_v2_session_generation_check" CHECK ("state_delta_v2_session"."generation" >= 1 and "state_delta_v2_session"."generation" <= 2),
	CONSTRAINT "state_delta_v2_session_status_check" CHECK ("state_delta_v2_session"."status" in ('prepared','running','staged','failed','completed','conflict')),
	CONSTRAINT "state_delta_v2_session_attempt_check" CHECK ("state_delta_v2_session"."attempt_count" >= 1 and "state_delta_v2_session"."attempt_count" <= 2),
	CONSTRAINT "state_delta_v2_session_metadata_check" CHECK (octet_length("state_delta_v2_session"."metadata"::text) <= 16384),
	CONSTRAINT "state_delta_v2_session_reserved_check" CHECK ("state_delta_v2_session"."reserved_bytes" >= 0 and "state_delta_v2_session"."reserved_bytes" <= 134217728),
	CONSTRAINT "state_delta_v2_session_logical_check" CHECK ("state_delta_v2_session"."logical_bytes" >= 0 and "state_delta_v2_session"."logical_bytes" <= 134217728)
);
--> statement-breakpoint
CREATE TABLE "state_delta_v2_tombstone" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"save_id" uuid NOT NULL,
	"request_key" uuid NOT NULL,
	"generation" integer NOT NULL,
	"expired_at" timestamp with time zone NOT NULL,
	"retain_until" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "state_delta_v2_tombstone_generation_check" CHECK ("state_delta_v2_tombstone"."generation" > 0),
	CONSTRAINT "state_delta_v2_tombstone_retention_check" CHECK ("state_delta_v2_tombstone"."retain_until" >= "state_delta_v2_tombstone"."expired_at" + interval '24 hours')
);
--> statement-breakpoint
ALTER TABLE "state_delta_v2_chunk" ADD CONSTRAINT "state_delta_v2_chunk_session_id_state_delta_v2_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "state_delta_v2_session"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "state_delta_v2_session" ADD CONSTRAINT "state_delta_v2_session_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "state_delta_v2_session" ADD CONSTRAINT "state_delta_v2_session_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "state_delta_v2_tombstone" ADD CONSTRAINT "state_delta_v2_tombstone_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "state_delta_v2_tombstone" ADD CONSTRAINT "state_delta_v2_tombstone_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "state_delta_v2_session_idempotency_unique" ON "state_delta_v2_session" USING btree ("user_id","save_id","request_key");--> statement-breakpoint
CREATE INDEX "state_delta_v2_session_expiry_idx" ON "state_delta_v2_session" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "state_delta_v2_tombstone_idempotency_unique" ON "state_delta_v2_tombstone" USING btree ("user_id","save_id","request_key");--> statement-breakpoint
CREATE INDEX "state_delta_v2_tombstone_retention_idx" ON "state_delta_v2_tombstone" USING btree ("retain_until");--> statement-breakpoint
CREATE TABLE "state_delta_v2_file" (
	"session_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"direction" text NOT NULL,
	"manifest_index" integer NOT NULL,
	"path" text NOT NULL,
	"byte_length" bigint NOT NULL,
	"sha256" text NOT NULL,
	CONSTRAINT "state_delta_v2_file_pk" PRIMARY KEY("session_id","generation","direction","manifest_index"),
	CONSTRAINT "state_delta_v2_file_generation_check" CHECK ("generation" > 0),
	CONSTRAINT "state_delta_v2_file_direction_check" CHECK ("direction" IN ('input','output')),
	CONSTRAINT "state_delta_v2_file_index_check" CHECK ("manifest_index" >= 0 AND "manifest_index" < 4096),
	CONSTRAINT "state_delta_v2_file_path_check" CHECK (length("path") > 0 AND octet_length("path") <= 4096),
	CONSTRAINT "state_delta_v2_file_length_check" CHECK ("byte_length" >= 0),
	CONSTRAINT "state_delta_v2_file_sha_check" CHECK ("sha256" ~ '^[a-f0-9]{64}$')
);--> statement-breakpoint
ALTER TABLE "state_delta_v2_file" ADD CONSTRAINT "state_delta_v2_file_session_id_state_delta_v2_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "state_delta_v2_session"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "state_delta_v2_file_path_unique" ON "state_delta_v2_file" USING btree ("session_id","generation","direction","path");
