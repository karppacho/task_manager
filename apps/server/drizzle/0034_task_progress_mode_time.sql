-- An existing mode without a timestamp must not be interpreted as active in earlier periods.
ALTER TABLE task_progress_modes ADD COLUMN changed_at timestamptz NOT NULL DEFAULT now();
