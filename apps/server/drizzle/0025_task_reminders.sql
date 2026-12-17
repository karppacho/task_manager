CREATE TABLE "task_reminders" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "task_id" uuid NOT NULL REFERENCES "tasks"("id") ON DELETE cascade,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "remind_at" timestamp with time zone NOT NULL,
  "comment" text,
  "state" text DEFAULT 'pending' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "fired_at" timestamp with time zone,
  "cancelled_reason" text,
  "delivery_cancelled_at" timestamp with time zone,
  CONSTRAINT "task_reminders_state_check" CHECK ("state" IN ('pending','triggered','cancelled')),
  CONSTRAINT "task_reminders_comment_length" CHECK ("comment" IS NULL OR length("comment") <= 2000)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "task_reminders_one_pending" ON "task_reminders" ("task_id","user_id") WHERE state = 'pending';
CREATE INDEX "task_reminders_due_idx" ON "task_reminders" ("remind_at","id") WHERE state = 'pending';
CREATE INDEX "task_reminders_user_idx" ON "task_reminders" ("user_id","remind_at","id");
CREATE INDEX "task_reminders_task_idx" ON "task_reminders" ("task_id");
--> statement-breakpoint
CREATE TABLE "task_reminder_pushes" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "reminder_id" uuid NOT NULL REFERENCES "task_reminders"("id") ON DELETE cascade,
  "notification_id" uuid NOT NULL REFERENCES "notifications"("id") ON DELETE cascade,
  "subscription_id" uuid NOT NULL REFERENCES "push_subscriptions"("id") ON DELETE cascade,
  "state" text DEFAULT 'queued' NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "retry_at" timestamp with time zone DEFAULT now() NOT NULL,
  "lease_until" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "finished_at" timestamp with time zone,
  CONSTRAINT "task_reminder_pushes_state_check" CHECK ("state" IN ('queued','sending','sent','skipped'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "task_reminder_pushes_device" ON "task_reminder_pushes" ("notification_id","subscription_id");
CREATE INDEX "task_reminder_pushes_reminder_idx" ON "task_reminder_pushes" ("reminder_id");
CREATE INDEX "task_reminder_pushes_subscription_idx" ON "task_reminder_pushes" ("subscription_id");
CREATE INDEX "task_reminder_pushes_due" ON "task_reminder_pushes" ("retry_at") WHERE state IN ('queued','sending');
