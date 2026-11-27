CREATE TABLE "version_binding_provenance" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"save_id" uuid NOT NULL,
	"artifact_id" text NOT NULL,
	"origin_kind" text NOT NULL,
	"binding_sha256" text NOT NULL,
	"binding_signature" text NOT NULL,
	"bound_at_save_version" integer NOT NULL,
	"bound_state_digest" text NOT NULL,
	"key_id" text NOT NULL,
	"attestation_mac" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"issued_by" text NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"supersedes_id" uuid,
	"superseded_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_reason" text,
	CONSTRAINT "version_binding_provenance_artifact_check" CHECK (length(btrim("version_binding_provenance"."artifact_id")) > 0),
	CONSTRAINT "version_binding_provenance_origin_kind_check" CHECK ("version_binding_provenance"."origin_kind" in ('system_init', 'explicit_upgrade', 'controlled_backfill')),
	CONSTRAINT "version_binding_provenance_binding_sha_check" CHECK ("version_binding_provenance"."binding_sha256" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "version_binding_provenance_binding_sig_check" CHECK ("version_binding_provenance"."binding_signature" ~ '^sha256:[a-f0-9]{64}$'),
	CONSTRAINT "version_binding_provenance_save_version_check" CHECK ("version_binding_provenance"."bound_at_save_version" >= 0),
	CONSTRAINT "version_binding_provenance_state_digest_check" CHECK ("version_binding_provenance"."bound_state_digest" ~ '^sha256:[a-f0-9]{64}$'),
	CONSTRAINT "version_binding_provenance_key_id_check" CHECK ("version_binding_provenance"."key_id" ~ '^[A-Za-z0-9_-]{1,32}$'),
	CONSTRAINT "version_binding_provenance_mac_check" CHECK ("version_binding_provenance"."attestation_mac" ~ '^hmac-sha256:[a-f0-9]{64}$'),
	CONSTRAINT "version_binding_provenance_status_check" CHECK ("version_binding_provenance"."status" in ('active', 'superseded', 'revoked')),
	CONSTRAINT "version_binding_provenance_issued_by_check" CHECK (length(btrim("version_binding_provenance"."issued_by")) > 0 and octet_length("version_binding_provenance"."issued_by") <= 64),
	CONSTRAINT "version_binding_provenance_revoked_reason_check" CHECK ("version_binding_provenance"."revoked_reason" is null or octet_length("version_binding_provenance"."revoked_reason") <= 512),
	CONSTRAINT "version_binding_provenance_status_consistency_check" CHECK ((("version_binding_provenance"."status" = 'active' and "version_binding_provenance"."revoked_at" is null and "version_binding_provenance"."superseded_at" is null) or ("version_binding_provenance"."status" = 'superseded' and "version_binding_provenance"."superseded_at" is not null and "version_binding_provenance"."revoked_at" is null) or ("version_binding_provenance"."status" = 'revoked' and "version_binding_provenance"."revoked_at" is not null and "version_binding_provenance"."superseded_at" is null))),
	CONSTRAINT "version_binding_provenance_supersedes_self_check" CHECK ("version_binding_provenance"."supersedes_id" is null or "version_binding_provenance"."supersedes_id" <> "version_binding_provenance"."id")
);
--> statement-breakpoint
ALTER TABLE "version_binding_provenance" ADD CONSTRAINT "version_binding_provenance_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "version_binding_provenance" ADD CONSTRAINT "version_binding_provenance_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "version_binding_provenance" ADD CONSTRAINT "version_binding_provenance_supersedes_id_version_binding_provenance_id_fk" FOREIGN KEY ("supersedes_id") REFERENCES "public"."version_binding_provenance"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "version_binding_provenance_active_unique" ON "version_binding_provenance" USING btree ("user_id","save_id") WHERE "version_binding_provenance"."status" = 'active';--> statement-breakpoint
CREATE INDEX "version_binding_provenance_lookup_idx" ON "version_binding_provenance" USING btree ("user_id","save_id","binding_sha256") WHERE "version_binding_provenance"."status" = 'active';--> statement-breakpoint
CREATE INDEX "version_binding_provenance_audit_idx" ON "version_binding_provenance" USING btree ("save_id","issued_at" DESC);