CREATE TABLE "admin_journal" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "admin_journal_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"actor_id" uuid,
	"actor_name" text NOT NULL,
	"action" text NOT NULL,
	"target_kind" text NOT NULL,
	"target_id" uuid,
	"target_name" text DEFAULT '' NOT NULL,
	"before" jsonb,
	"after" jsonb,
	"basis" text NOT NULL,
	CONSTRAINT "admin_journal_target_kind" CHECK (target_kind IN ('user', 'unit', 'office', 'chat', 'system'))
);
--> statement-breakpoint
CREATE TABLE "offices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"sort" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "offices_name_not_blank" CHECK (btrim(name) <> '')
);
--> statement-breakpoint
ALTER TABLE "units" ADD COLUMN "admin_rights" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "office_id" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "admin_rights" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
CREATE INDEX "admin_journal_target_idx" ON "admin_journal" USING btree ("target_kind","target_id","id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "admin_journal_actor_idx" ON "admin_journal" USING btree ("actor_id","id" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "offices_name_lower_key" ON "offices" USING btree (lower(btrim("name")));--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_office_id_offices_id_fk" FOREIGN KEY ("office_id") REFERENCES "public"."offices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "units_name_lower_key" ON "units" USING btree (lower(btrim("name")));--> statement-breakpoint
CREATE INDEX "users_unit_idx" ON "users" USING btree ("unit_id");--> statement-breakpoint
CREATE INDEX "users_office_idx" ON "users" USING btree ("office_id");--> statement-breakpoint
ALTER TABLE "units" ADD CONSTRAINT "units_name_not_blank" CHECK (btrim(name) <> '');--> statement-breakpoint
ALTER TABLE "units" ADD CONSTRAINT "units_admin_rights_object" CHECK (jsonb_typeof(admin_rights) = 'object');--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_admin_rights_object" CHECK (jsonb_typeof(admin_rights) = 'object');--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_admin_has_no_rights" CHECK (NOT is_admin OR admin_rights = '{}'::jsonb);--> statement-breakpoint
-- The admin journal only grows: no change, no deletion, no truncation (written by hand, drizzle does not track triggers).
CREATE FUNCTION "admin_journal_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'admin_journal is append-only' USING ERRCODE = '42501';
END
$$;--> statement-breakpoint
CREATE TRIGGER "admin_journal_no_change" BEFORE UPDATE OR DELETE ON "admin_journal" FOR EACH ROW EXECUTE FUNCTION "admin_journal_append_only"();--> statement-breakpoint
CREATE TRIGGER "admin_journal_no_truncate" BEFORE TRUNCATE ON "admin_journal" FOR EACH STATEMENT EXECUTE FUNCTION "admin_journal_append_only"();--> statement-breakpoint
-- Disabling an account only hid its AI connections, it never revoked them: an unblock (wave C) would bring them back.
UPDATE "oauth_tokens" SET "revoked_at" = now() WHERE "revoked_at" IS NULL AND "user_id" IN (SELECT "id" FROM "users" WHERE "disabled_at" IS NOT NULL);--> statement-breakpoint
UPDATE "mcp_keys" SET "revoked_at" = now() WHERE "revoked_at" IS NULL AND "user_id" IN (SELECT "id" FROM "users" WHERE "disabled_at" IS NOT NULL);--> statement-breakpoint
DELETE FROM "oauth_codes" WHERE "user_id" IN (SELECT "id" FROM "users" WHERE "disabled_at" IS NOT NULL);