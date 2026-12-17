ALTER TABLE "notifications" ADD COLUMN "telegram_mode" "notification_mode" DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "telegram_delivered_at" timestamp with time zone DEFAULT now();--> statement-breakpoint
CREATE INDEX "notifications_telegram_owed_idx" ON "notifications" USING btree ("created_at") WHERE telegram_delivered_at IS NULL;