CREATE TABLE "file_cleanup_outbox" (
	"storage_key" text PRIMARY KEY NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"lease_token" uuid,
	CONSTRAINT "file_cleanup_attempts" CHECK ("file_cleanup_outbox"."attempts" >= 0),
	CONSTRAINT "file_cleanup_lease_pair" CHECK (("file_cleanup_outbox"."lease_token" IS NULL) = ("file_cleanup_outbox"."lease_until" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "task_tombstones" (
	"task_id" uuid PRIMARY KEY NOT NULL,
	"operation_id" uuid NOT NULL,
	"requested_task_id" uuid NOT NULL,
	"removed_by" uuid,
	"removed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmation_digest" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mcp_requests" ADD COLUMN "executed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mcp_requests" ADD COLUMN "task_ids" uuid[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_requests" ADD COLUMN "redacted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_tombstones" ADD CONSTRAINT "task_tombstones_removed_by_users_id_fk" FOREIGN KEY ("removed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "file_cleanup_ready_idx" ON "file_cleanup_outbox" USING btree ("next_attempt_at");--> statement-breakpoint
CREATE INDEX "task_tombstones_operation_idx" ON "task_tombstones" USING btree ("operation_id");--> statement-breakpoint
CREATE INDEX "task_tombstones_actor_idx" ON "task_tombstones" USING btree ("removed_by");
--> statement-breakpoint
-- Preserve execution identity for existing full responses before TTL can discard their task references.
UPDATE "mcp_requests" r SET "executed_at" = r.created_at,
  "task_ids" = ARRAY(SELECT t.id FROM tasks t WHERE strpos(lower(r.result::text),t.id::text)>0)
WHERE r.result IS NOT NULL;
