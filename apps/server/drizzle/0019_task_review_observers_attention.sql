ALTER TYPE "public"."task_status" ADD VALUE 'review' BEFORE 'done';--> statement-breakpoint
CREATE TABLE "task_attention" (
	"user_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"seen_at" timestamp with time zone,
	CONSTRAINT "task_attention_user_id_event_id_pk" PRIMARY KEY("user_id","event_id")
);
--> statement-breakpoint
CREATE TABLE "task_observers" (
	"task_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_observers_task_id_user_id_pk" PRIMARY KEY("task_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "require_result_comment" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "result_comment" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "last_submitted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_attention" ADD CONSTRAINT "task_attention_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_attention" ADD CONSTRAINT "task_attention_event_id_task_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."task_events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_observers" ADD CONSTRAINT "task_observers_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_observers" ADD CONSTRAINT "task_observers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "task_attention_unseen_user_event_idx" ON "task_attention" USING btree ("user_id","event_id") WHERE seen_at IS NULL;--> statement-breakpoint
CREATE INDEX "task_attention_event_idx" ON "task_attention" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "task_observers_user_idx" ON "task_observers" USING btree ("user_id");