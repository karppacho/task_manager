CREATE TABLE "hot_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"holder_task_id" uuid NOT NULL,
	"requested_by" uuid NOT NULL,
	"comment" text,
	"state" text DEFAULT 'pending' NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"decision_comment" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hot_requests_not_self" CHECK (task_id <> holder_task_id),
	CONSTRAINT "hot_requests_decision_consistent" CHECK ((state = 'pending') = (decided_at IS NULL))
);
--> statement-breakpoint
ALTER TABLE "hot_requests" ADD CONSTRAINT "hot_requests_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hot_requests" ADD CONSTRAINT "hot_requests_holder_task_id_tasks_id_fk" FOREIGN KEY ("holder_task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hot_requests" ADD CONSTRAINT "hot_requests_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hot_requests" ADD CONSTRAINT "hot_requests_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "hot_requests_one_pending" ON "hot_requests" USING btree ("task_id") WHERE state = 'pending';--> statement-breakpoint
CREATE INDEX "hot_requests_holder_idx" ON "hot_requests" USING btree ("holder_task_id") WHERE state = 'pending';