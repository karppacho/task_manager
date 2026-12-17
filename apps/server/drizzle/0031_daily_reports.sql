CREATE TABLE daily_report_days (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  report_date date NOT NULL,
  reminded_at timestamptz NOT NULL,
  shift_ends_at timestamptz,
  report_id uuid UNIQUE,
  message_id uuid UNIQUE,
  version integer NOT NULL DEFAULT 0,
  updated_at timestamptz,
  worked_tasks jsonb NOT NULL DEFAULT '[]',
  own_item_ids uuid[] NOT NULL DEFAULT '{}',
  CONSTRAINT daily_report_response_fields CHECK (
    (version = 0 AND report_id IS NULL AND message_id IS NULL AND updated_at IS NULL)
    OR (version > 0 AND report_id IS NOT NULL AND message_id IS NOT NULL AND updated_at IS NOT NULL)
  )
);
--> statement-breakpoint
CREATE UNIQUE INDEX daily_report_user_date_idx ON daily_report_days (user_id, report_date);
--> statement-breakpoint
CREATE TABLE daily_report_own_items (
  day_id uuid NOT NULL REFERENCES daily_report_days(id) ON DELETE CASCADE,
  item_id uuid NOT NULL,
  task_id uuid UNIQUE REFERENCES tasks(id) ON DELETE SET NULL,
  title text NOT NULL,
  due_date date NOT NULL,
  status text NOT NULL CONSTRAINT daily_report_own_item_status CHECK (status IN ('active', 'completed')),
  PRIMARY KEY (day_id, item_id)
);
