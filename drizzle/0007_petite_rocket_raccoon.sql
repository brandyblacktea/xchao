CREATE TABLE "portrait" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"save_id" uuid NOT NULL,
	"character_key" text NOT NULL,
	"outfit" text DEFAULT '常态' NOT NULL,
	"expression" text DEFAULT '平静' NOT NULL,
	"state" text DEFAULT '常态' NOT NULL,
	"path" text NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"selected" boolean DEFAULT false NOT NULL,
	"source" text DEFAULT 'upload' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "portrait_save_character_combo_key" UNIQUE("save_id","character_key","outfit","expression","state")
);
--> statement-breakpoint
ALTER TABLE "meeting_round" ALTER COLUMN "generation_epoch" SET DEFAULT 0;--> statement-breakpoint
ALTER TABLE "message" ALTER COLUMN "generation_attempt" SET DEFAULT 0;--> statement-breakpoint
ALTER TABLE "portrait" ADD CONSTRAINT "portrait_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "portrait_save_character_idx" ON "portrait" USING btree ("save_id","character_key");