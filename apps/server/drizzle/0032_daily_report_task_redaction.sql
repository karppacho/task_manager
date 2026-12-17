ALTER TABLE daily_report_own_items
  ALTER COLUMN title DROP NOT NULL,
  ALTER COLUMN due_date DROP NOT NULL,
  ALTER COLUMN status DROP NOT NULL,
  ADD CONSTRAINT daily_report_own_item_live_fields CHECK (
    task_id IS NULL OR (title IS NOT NULL AND due_date IS NOT NULL AND status IS NOT NULL)
  );
--> statement-breakpoint
-- Existing removals may already have cleared the task FK without removing report snapshots.
UPDATE daily_report_own_items
SET title = NULL, due_date = NULL, status = NULL
WHERE task_id IS NULL;
--> statement-breakpoint
UPDATE daily_report_days day
SET worked_tasks = COALESCE((
      SELECT jsonb_agg(entry ORDER BY position)
      FROM jsonb_array_elements(day.worked_tasks) WITH ORDINALITY AS ref(entry, position)
      WHERE NOT EXISTS (SELECT 1 FROM task_tombstones WHERE task_id = (entry->>'id')::uuid)
    ), '[]'::jsonb),
    own_item_ids = ARRAY(
      SELECT id
      FROM unnest(day.own_item_ids) WITH ORDINALITY AS ref(id, position)
      WHERE NOT EXISTS (
        SELECT 1 FROM daily_report_own_items
        WHERE day_id = day.id AND item_id = ref.id AND task_id IS NULL
      )
      ORDER BY position
    )
WHERE EXISTS (
    SELECT 1 FROM jsonb_array_elements(day.worked_tasks) AS ref(entry)
    JOIN task_tombstones ON task_id = (entry->>'id')::uuid
  )
  OR EXISTS (
    SELECT 1 FROM daily_report_own_items
    WHERE day_id = day.id AND item_id = ANY(day.own_item_ids) AND task_id IS NULL
  );
