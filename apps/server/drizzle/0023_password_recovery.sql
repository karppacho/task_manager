CREATE TABLE "password_recovery_requests" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "password_recovery_requests_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1) NOT NULL,
	"email_hash" text NOT NULL,
	"ip_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"user_id" uuid,
	"token_hash" text,
	"auth_fingerprint" text,
	"verified_at" timestamp with time zone,
	"issued_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"used_at" timestamp with time zone,
	"invalidated_at" timestamp with time zone,
	"failures" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "password_recovery_requests_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "password_recovery_requests_hashes" CHECK ("password_recovery_requests"."email_hash" ~ '^[0-9a-f]{64}$' AND ("password_recovery_requests"."ip_hash" IS NULL OR "password_recovery_requests"."ip_hash" ~ '^[0-9a-f]{64}$') AND ("password_recovery_requests"."token_hash" IS NULL OR "password_recovery_requests"."token_hash" ~ '^[0-9a-f]{64}$')),
	CONSTRAINT "password_recovery_requests_failures" CHECK ("password_recovery_requests"."failures" BETWEEN 0 AND 5),
	CONSTRAINT "password_recovery_requests_proof" CHECK (("password_recovery_requests"."token_hash" IS NULL AND "password_recovery_requests"."user_id" IS NULL AND "password_recovery_requests"."auth_fingerprint" IS NULL AND "password_recovery_requests"."verified_at" IS NULL AND "password_recovery_requests"."issued_at" IS NULL AND "password_recovery_requests"."expires_at" IS NULL AND "password_recovery_requests"."sent_at" IS NULL AND "password_recovery_requests"."used_at" IS NULL) OR ("password_recovery_requests"."token_hash" IS NOT NULL AND "password_recovery_requests"."user_id" IS NOT NULL AND "password_recovery_requests"."auth_fingerprint" IS NOT NULL AND "password_recovery_requests"."verified_at" IS NOT NULL AND "password_recovery_requests"."issued_at" IS NOT NULL AND "password_recovery_requests"."expires_at" IS NOT NULL AND "password_recovery_requests"."expires_at" = "password_recovery_requests"."issued_at" + interval '30 minutes'))
);
--> statement-breakpoint
ALTER TABLE "password_recovery_requests" ADD CONSTRAINT "password_recovery_requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "password_recovery_requests_email_created_idx" ON "password_recovery_requests" USING btree ("email_hash","created_at");
--> statement-breakpoint
CREATE INDEX "password_recovery_requests_ip_created_idx" ON "password_recovery_requests" USING btree ("ip_hash","created_at");
--> statement-breakpoint
CREATE INDEX "password_recovery_requests_user_idx" ON "password_recovery_requests" USING btree ("user_id");
