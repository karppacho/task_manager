ALTER TABLE users
  ADD COLUMN task_visibility_scope jsonb,
  ADD CONSTRAINT users_task_visibility_scope CHECK (
    task_visibility_scope IS NULL OR (
      NOT is_admin AND role = 'member'
      AND admin_rights -> 'see_all_tasks' IS NOT DISTINCT FROM 'false'::jsonb
      AND jsonb_typeof(task_visibility_scope) = 'object'
      AND jsonb_typeof(task_visibility_scope -> 'unitIds') IS NOT DISTINCT FROM 'array'
      AND jsonb_typeof(task_visibility_scope -> 'officeIds') IS NOT DISTINCT FROM 'array'
    )
  );
