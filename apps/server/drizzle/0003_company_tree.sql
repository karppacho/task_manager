CREATE TABLE "user_job_titles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"title" text NOT NULL,
	"changed_by" uuid,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX "tasks_one_hot_per_responsible";--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "declined_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "decline_comment" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "manager_id" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "job_title" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "phone" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "email" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "last_login_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "user_job_titles" ADD CONSTRAINT "user_job_titles_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_job_titles" ADD CONSTRAINT "user_job_titles_changed_by_users_id_fk" FOREIGN KEY ("changed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "user_job_titles_user_idx" ON "user_job_titles" USING btree ("user_id","changed_at");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_manager_id_users_id_fk" FOREIGN KEY ("manager_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "users_manager_idx" ON "users" USING btree ("manager_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_one_hot_per_responsible" ON "tasks" USING btree ("responsible_id") WHERE priority = 'hot' AND status <> 'done' AND declined_at IS NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_declined_only_new" CHECK (declined_at IS NULL OR status = 'new');--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_decline_has_reason" CHECK ((declined_at IS NULL) = (decline_comment IS NULL));--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_manager_not_self" CHECK (manager_id IS NULL OR manager_id <> id);--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_owner_has_no_manager" CHECK (role <> 'owner' OR manager_id IS NULL);--> statement-breakpoint
-- Data: until now everyone reported to the owner; keep it so, the tree is rebuilt from here by hand.
UPDATE "users" SET "manager_id" = (SELECT "id" FROM "users" WHERE "role" = 'owner') WHERE "role" <> 'owner' AND "manager_id" IS NULL;
--> statement-breakpoint
-- The old position becomes the role in the company and the first entry of its history.
UPDATE "users" u SET "job_title" = p."name" FROM "positions" p WHERE u."position_id" = p."id" AND u."job_title" = '';
--> statement-breakpoint
INSERT INTO "user_job_titles" ("user_id", "title", "changed_by", "changed_at")
SELECT "id", "job_title", NULL, "created_at" FROM "users" WHERE "job_title" <> '';
--> statement-breakpoint
-- Tasks already in work or done: «taken into work» is when they were started, else when created.
UPDATE "tasks" t SET "started_at" = COALESCE(
  (SELECT min(e."at") FROM "task_events" e WHERE e."task_id" = t."id" AND e."type" = 'task_started'),
  t."created_at"
) WHERE t."status" <> 'new';
