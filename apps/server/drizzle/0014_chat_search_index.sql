-- The search in the chats of tasks (TaskService.search): a trigram index on the text of the live messages of tasks, in the form the query
-- uses (lower case, «ё» as «е»), so that a word is found without reading every message.
-- drizzle-kit generated the index (schema.ts, meta/0014_snapshot.json); the extension is added by hand, before it. pg_trgm is a trusted
-- extension (Postgres 13+): the owner of the database may create it. No CONCURRENTLY: the migrations run in one transaction, so the
-- writes to messages wait while the index is built (seconds for tens of thousands of messages).
CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
CREATE INDEX "messages_task_search_idx" ON "messages" USING gin (replace(lower("body"), 'ё', 'е') gin_trgm_ops) WHERE task_id IS NOT NULL AND deleted_at IS NULL;
