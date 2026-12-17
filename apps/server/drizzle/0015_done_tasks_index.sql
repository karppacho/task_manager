-- Done tasks by completion, newest first («Долг» 16): the window of the web list (done within 30 days) and the pages of the archive
-- past it (tasks/archive.ts: ORDER BY completed_at DESC, id DESC and the cursor (completed_at, id) < (…)). NULLS FIRST is what a plain
-- DESC means, so the index serves that order. No CONCURRENTLY: the migrations run in one transaction.
CREATE INDEX "tasks_done_completed_idx" ON "tasks" USING btree ("completed_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE status = 'done';