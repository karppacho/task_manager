ALTER TABLE "sessions" ADD COLUMN "refresh_started_at" timestamp with time zone;
--> statement-breakpoint
CREATE TABLE "web_session_tokens" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "session_id" uuid NOT NULL,
  "generation" integer NOT NULL,
  "refresh_token_hash" text NOT NULL,
  "access_token_hash" text NOT NULL,
  "access_expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "used_at" timestamp with time zone,
  CONSTRAINT "web_session_tokens_refresh_token_hash_unique" UNIQUE("refresh_token_hash"),
  CONSTRAINT "web_session_tokens_access_token_hash_unique" UNIQUE("access_token_hash"),
  CONSTRAINT "web_session_tokens_generation" CHECK ("generation" >= 0),
  CONSTRAINT "web_session_tokens_refresh_hash" CHECK ("refresh_token_hash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "web_session_tokens_access_hash" CHECK ("access_token_hash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "web_session_tokens_access_lifetime" CHECK ("access_expires_at" > "created_at" AND "access_expires_at" <= "created_at" + interval '15 minutes'),
  CONSTRAINT "web_session_tokens_used_at" CHECK ("used_at" IS NULL OR "used_at" >= "created_at")
);
--> statement-breakpoint
ALTER TABLE "web_session_tokens" ADD CONSTRAINT "web_session_tokens_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "web_session_tokens_generation_idx" ON "web_session_tokens" USING btree ("session_id","generation");
--> statement-breakpoint
CREATE UNIQUE INDEX "web_session_tokens_current_idx" ON "web_session_tokens" USING btree ("session_id") WHERE "used_at" IS NULL;
