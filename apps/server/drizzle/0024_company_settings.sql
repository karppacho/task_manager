CREATE TABLE "company_settings" (
  "id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
  "display_name" text DEFAULT 'Моя компания' NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_by" uuid,
  CONSTRAINT "company_settings_singleton" CHECK ("company_settings"."id" = 1),
  CONSTRAINT "company_settings_name" CHECK (char_length(btrim("company_settings"."display_name")) BETWEEN 1 AND 160)
);
--> statement-breakpoint
ALTER TABLE "company_settings" ADD CONSTRAINT "company_settings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
INSERT INTO "company_settings" ("id", "display_name") VALUES (1, 'Моя компания');
