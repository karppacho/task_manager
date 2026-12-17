CREATE TABLE task_progress_modes (
  task_id uuid PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  enabled boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE task_progress_entries (
  task_id uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  progress_date date NOT NULL,
  percent integer NOT NULL,
  recorded_by uuid REFERENCES users(id) ON DELETE SET NULL,
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (task_id, progress_date),
  CONSTRAINT task_progress_entries_percent CHECK (percent BETWEEN 0 AND 100)
);
--> statement-breakpoint
CREATE INDEX task_progress_entries_date_idx ON task_progress_entries (progress_date);
