-- The whole company uses the system now: 'director' becomes 'member' (anyone who is not the owner).
-- Renaming the value keeps every row and the column default; drizzle-kit's drop-and-recreate would not.
ALTER TYPE "public"."role" RENAME VALUE 'director' TO 'member';--> statement-breakpoint
ALTER TABLE "users" ALTER COLUMN "role" SET DEFAULT 'member';
