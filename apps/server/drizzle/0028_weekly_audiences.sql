CREATE TABLE colleague_poll_direction_tally (
  poll_id uuid NOT NULL REFERENCES colleague_polls ON DELETE CASCADE,
  direction_id uuid NOT NULL REFERENCES users ON DELETE RESTRICT,
  candidate_id uuid NOT NULL REFERENCES users ON DELETE RESTRICT,
  votes integer NOT NULL DEFAULT 0 CONSTRAINT colleague_direction_votes_non_negative CHECK (votes >= 0),
  PRIMARY KEY (poll_id, direction_id, candidate_id)
);
--> statement-breakpoint
CREATE TABLE weekly_rating_publications (
  week_from date NOT NULL,
  audience_key text NOT NULL,
  published_at timestamptz NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (week_from, audience_key)
);
--> statement-breakpoint
-- Historical general-chat cards belong to the company. Repeated announcements use the first publication.
INSERT INTO weekly_rating_publications(week_from, audience_key, published_at, payload)
SELECT DISTINCT ON (payload->>'from') (payload->>'from')::date, 'company', created_at, payload
FROM messages
WHERE kind = 'top_five' AND chat_id IS NULL AND task_id IS NULL AND deleted_at IS NULL
  AND payload->>'from' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND pg_input_is_valid(payload->>'from', 'date')
  AND jsonb_typeof(payload->'rows') = 'array'
ORDER BY payload->>'from', created_at, id;
