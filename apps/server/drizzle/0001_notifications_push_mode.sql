ALTER TABLE "notifications" ADD COLUMN "push_mode" "notification_mode" DEFAULT 'instant' NOT NULL;--> statement-breakpoint
-- Rows written before delivery existed: keep them out of the feed's unread count and out of push.
UPDATE "notifications" SET "read_at" = COALESCE("read_at", now()), "delivered_at" = COALESCE("delivered_at", now());
--> statement-breakpoint
-- Defaults were keyed by task events; they are keyed by notification kinds now (seedReferenceData adds them).
DELETE FROM "notification_defaults" WHERE "event" NOT IN ('assigned', 'changed', 'due_request', 'due_decision', 'closed', 'mention', 'reminder', 'overdue', 'owner_alert', 'owner_activity');
--> statement-breakpoint
DELETE FROM "notification_prefs" WHERE "event" NOT IN ('assigned', 'changed', 'due_request', 'due_decision', 'closed', 'mention', 'reminder', 'overdue', 'owner_alert', 'owner_activity');
