DROP INDEX IF EXISTS "save_background_cron_idx";--> statement-breakpoint
ALTER TABLE "save" DROP CONSTRAINT IF EXISTS "save_advance_mode_check";--> statement-breakpoint
ALTER TABLE "save" DROP COLUMN IF EXISTS "advance_mode";
