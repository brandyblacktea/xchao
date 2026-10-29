CREATE TABLE "department_order" (
	"user_id" uuid NOT NULL,
	"save_id" uuid NOT NULL,
	"parent_key" text NOT NULL,
	"department_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"version" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "department_order_user_id_save_id_parent_key_pk" PRIMARY KEY("user_id","save_id","parent_key")
);
--> statement-breakpoint
ALTER TABLE "department_order" ADD CONSTRAINT "department_order_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "department_order" ADD CONSTRAINT "department_order_save_id_save_id_fk" FOREIGN KEY ("save_id") REFERENCES "public"."save"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "department_order_save_idx" ON "department_order" USING btree ("save_id","user_id");