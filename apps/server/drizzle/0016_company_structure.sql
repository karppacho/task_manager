CREATE TABLE "division_offices" (
	"division_id" uuid NOT NULL,
	"office_id" uuid NOT NULL,
	CONSTRAINT "division_offices_division_id_office_id_pk" PRIMARY KEY("division_id","office_id")
);
--> statement-breakpoint
CREATE TABLE "divisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"sort" integer DEFAULT 0 NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "divisions_name_not_blank" CHECK (btrim(regexp_replace(normalize("divisions"."name", NFKC), '[[:space:]]+', ' ', 'g')) <> '')
);
--> statement-breakpoint
CREATE TABLE "unit_divisions" (
	"unit_id" uuid NOT NULL,
	"division_id" uuid NOT NULL,
	CONSTRAINT "unit_divisions_unit_id_division_id_pk" PRIMARY KEY("unit_id","division_id")
);
--> statement-breakpoint
CREATE TABLE "user_divisions" (
	"user_id" uuid NOT NULL,
	"division_id" uuid NOT NULL,
	CONSTRAINT "user_divisions_user_id_division_id_pk" PRIMARY KEY("user_id","division_id")
);
--> statement-breakpoint
ALTER TABLE "offices" ADD COLUMN "address" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "division_scope" text DEFAULT 'unspecified' NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "division_id" uuid;--> statement-breakpoint
ALTER TABLE "units" ADD COLUMN "division_scope" text DEFAULT 'all' NOT NULL;--> statement-breakpoint
ALTER TABLE "units" ADD COLUMN "head_user_id" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "division_scope" text DEFAULT 'unspecified' NOT NULL;--> statement-breakpoint
ALTER TABLE "division_offices" ADD CONSTRAINT "division_offices_division_id_divisions_id_fk" FOREIGN KEY ("division_id") REFERENCES "public"."divisions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "division_offices" ADD CONSTRAINT "division_offices_office_id_offices_id_fk" FOREIGN KEY ("office_id") REFERENCES "public"."offices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "unit_divisions" ADD CONSTRAINT "unit_divisions_unit_id_units_id_fk" FOREIGN KEY ("unit_id") REFERENCES "public"."units"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "unit_divisions" ADD CONSTRAINT "unit_divisions_division_id_divisions_id_fk" FOREIGN KEY ("division_id") REFERENCES "public"."divisions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_divisions" ADD CONSTRAINT "user_divisions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_divisions" ADD CONSTRAINT "user_divisions_division_id_divisions_id_fk" FOREIGN KEY ("division_id") REFERENCES "public"."divisions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "division_offices_office_idx" ON "division_offices" USING btree ("office_id");--> statement-breakpoint
CREATE UNIQUE INDEX "divisions_name_normalized_key" ON "divisions" USING btree (lower(btrim(regexp_replace(normalize("name", NFKC), '[[:space:]]+', ' ', 'g'))));--> statement-breakpoint
CREATE INDEX "unit_divisions_division_idx" ON "unit_divisions" USING btree ("division_id");--> statement-breakpoint
CREATE INDEX "user_divisions_division_idx" ON "user_divisions" USING btree ("division_id");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_division_id_divisions_id_fk" FOREIGN KEY ("division_id") REFERENCES "public"."divisions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "units" ADD CONSTRAINT "units_head_user_id_users_id_fk" FOREIGN KEY ("head_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tasks_division_idx" ON "tasks" USING btree ("division_id");--> statement-breakpoint
CREATE INDEX "units_head_user_idx" ON "units" USING btree ("head_user_id");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_division_context" CHECK (("tasks"."division_scope" IN ('unspecified', 'company') AND "tasks"."division_id" IS NULL) OR ("tasks"."division_scope" = 'division' AND "tasks"."division_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "units" ADD CONSTRAINT "units_division_scope" CHECK ("units"."division_scope" IN ('all', 'selected'));--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_division_scope" CHECK ("users"."division_scope" IN ('unspecified', 'all', 'selected'));
--> statement-breakpoint
-- A scope and its links change together. Check their final transaction state, never an intermediate empty list.
CREATE FUNCTION assert_company_division_membership(kind text, parent uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE scope text; has_links boolean;
BEGIN
  IF kind = 'users' THEN
    SELECT division_scope INTO scope FROM users WHERE id = parent FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
    SELECT EXISTS (SELECT 1 FROM user_divisions WHERE user_id = parent) INTO has_links;
  ELSIF kind = 'units' THEN
    SELECT division_scope INTO scope FROM units WHERE id = parent FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
    SELECT EXISTS (SELECT 1 FROM unit_divisions WHERE unit_id = parent) INTO has_links;
  ELSE
    RAISE EXCEPTION 'Unknown division membership parent';
  END IF;
  IF (scope = 'selected') <> has_links THEN
    RAISE EXCEPTION 'Selected scope requires links; other scopes require an empty explicit list'
      USING ERRCODE = '23514', CONSTRAINT = kind || '_division_membership';
  END IF;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION check_company_division_parent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM assert_company_division_membership(TG_TABLE_NAME, NEW.id);
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION check_company_division_link() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_parent uuid; new_parent uuid;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    old_parent := (to_jsonb(OLD)->>TG_ARGV[1])::uuid;
    PERFORM assert_company_division_membership(TG_ARGV[0], old_parent);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    new_parent := (to_jsonb(NEW)->>TG_ARGV[1])::uuid;
    IF new_parent IS DISTINCT FROM old_parent THEN
      PERFORM assert_company_division_membership(TG_ARGV[0], new_parent);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER users_division_membership
AFTER INSERT OR UPDATE OF division_scope ON users
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_company_division_parent();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER units_division_membership
AFTER INSERT OR UPDATE OF division_scope ON units
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_company_division_parent();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER user_divisions_scope
AFTER INSERT OR UPDATE OR DELETE ON user_divisions
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_company_division_link('users', 'user_id');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER unit_divisions_scope
AFTER INSERT OR UPDATE OR DELETE ON unit_divisions
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_company_division_link('units', 'unit_id');
