CREATE TABLE manager_summary_clock (
  id integer PRIMARY KEY CONSTRAINT manager_summary_single_clock CHECK (id = 1),
  last_checked_at timestamptz NOT NULL
);
--> statement-breakpoint
INSERT INTO manager_summary_clock (id, last_checked_at) VALUES (1, now());
--> statement-breakpoint
CREATE TABLE manager_summary_tasks (
  message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  task_id uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  position integer NOT NULL,
  snapshot jsonb NOT NULL,
  PRIMARY KEY (message_id, task_id)
);
--> statement-breakpoint
CREATE INDEX manager_summary_tasks_source_idx ON manager_summary_tasks (task_id);
--> statement-breakpoint
CREATE UNIQUE INDEX chats_summary_recipient_idx ON chats (created_by) WHERE kind = 'summaries';
--> statement-breakpoint
CREATE UNIQUE INDEX messages_summary_period_idx ON messages (chat_id, (payload->>'period'), (payload->>'from'))
  WHERE kind = 'manager_summary';
--> statement-breakpoint
ALTER TABLE messages ADD CONSTRAINT messages_summary_fields CHECK (kind IS DISTINCT FROM 'manager_summary' OR
  (chat_id IS NOT NULL AND author_id IS NULL AND payload IS NOT NULL AND payload ?& ARRAY['period','from']
   AND (payload->>'period') IS NOT NULL AND (payload->>'period') IN ('week','month') AND (payload->>'from') IS NOT NULL));
--> statement-breakpoint
CREATE FUNCTION check_summary_chat_member() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT FROM chats WHERE id = NEW.chat_id AND kind = 'summaries'
             AND (created_by <> NEW.user_id OR NEW.removed_at IS NOT NULL)) THEN
    RAISE EXCEPTION 'A summary chat belongs only to its recipient' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER summary_chat_membership BEFORE INSERT OR UPDATE OF chat_id, user_id, removed_at ON chat_members
  FOR EACH ROW EXECUTE FUNCTION check_summary_chat_member();
--> statement-breakpoint
CREATE FUNCTION check_summary_chat_message() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.kind IS NOT DISTINCT FROM 'manager_summary') <> EXISTS (
    SELECT FROM chats WHERE id = NEW.chat_id AND kind = 'summaries'
  ) THEN
    RAISE EXCEPTION 'Summary messages belong exclusively in a summary chat' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER summary_chat_message BEFORE INSERT OR UPDATE OF chat_id, kind ON messages
  FOR EACH ROW WHEN (NEW.chat_id IS NOT NULL OR NEW.kind = 'manager_summary') EXECUTE FUNCTION check_summary_chat_message();
