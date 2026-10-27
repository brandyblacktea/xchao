CREATE TABLE "save_file" (
	"save_id" uuid NOT NULL,
	"path" text NOT NULL,
	"content" "bytea" NOT NULL,
	"size" integer NOT NULL,
	"sha256" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "save_file_save_id_path_pk" PRIMARY KEY("save_id","path")
);
--> statement-breakpoint
ALTER TABLE "save_file" ADD CONSTRAINT "save_file_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE cascade ON UPDATE no action;