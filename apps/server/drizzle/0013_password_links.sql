-- «Новый пароль»: its link is a row of invites with a kind of its own, and it counts the wrong codes typed at it (the fifth burns it).
-- Written by hand (drizzle-kit generate --custom); meta/0013_snapshot.json holds the schema after it, so a plain generate finds nothing to add.
ALTER TABLE "invites" ADD COLUMN "kind" text DEFAULT 'invite' NOT NULL;--> statement-breakpoint
ALTER TABLE "invites" ADD COLUMN "failures" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "invites" ADD CONSTRAINT "invites_kind" CHECK (kind IN ('invite', 'password'));
