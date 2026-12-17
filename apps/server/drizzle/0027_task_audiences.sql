ALTER TABLE tasks ADD COLUMN visibility text NOT NULL DEFAULT 'legacy',
  ADD CONSTRAINT tasks_visibility CHECK (visibility IN ('legacy','private','open'));
--> statement-breakpoint
CREATE TABLE task_additional_responsibles (
  task_id uuid NOT NULL REFERENCES tasks ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users ON DELETE RESTRICT,
  PRIMARY KEY (task_id, user_id)
);
CREATE INDEX task_additional_responsibles_user_idx ON task_additional_responsibles(user_id);
--> statement-breakpoint
CREATE TABLE task_audience_units (
  task_id uuid NOT NULL REFERENCES tasks ON DELETE CASCADE,
  unit_id uuid NOT NULL REFERENCES units ON DELETE RESTRICT,
  PRIMARY KEY (task_id, unit_id)
);
CREATE INDEX task_audience_units_unit_idx ON task_audience_units(unit_id);
--> statement-breakpoint
CREATE TABLE task_audience_offices (
  task_id uuid NOT NULL REFERENCES tasks ON DELETE CASCADE,
  office_id uuid NOT NULL REFERENCES offices ON DELETE RESTRICT,
  PRIMARY KEY (task_id, office_id)
);
CREATE INDEX task_audience_offices_office_idx ON task_audience_offices(office_id);
