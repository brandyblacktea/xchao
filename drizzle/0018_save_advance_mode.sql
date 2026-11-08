ALTER TABLE "save" ADD COLUMN "advance_mode" text DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE "save" ADD CONSTRAINT "save_advance_mode_check" CHECK ("save"."advance_mode" in ('off', 'lazy', 'background'));--> statement-breakpoint
CREATE INDEX "save_background_cron_idx" ON "save" USING btree ("updated_at") WHERE "save"."advance_mode" = 'background' and "save"."auto_on" = true and "save"."archived" = false;
