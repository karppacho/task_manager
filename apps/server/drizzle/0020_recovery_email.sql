CREATE TABLE "email_verifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"email" text NOT NULL,
	"token_hash" text NOT NULL,
	"auth_fingerprint" text NOT NULL,
	"ip_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"sent_at" timestamp with time zone,
	"used_at" timestamp with time zone,
	"invalidated_at" timestamp with time zone,
	"failures" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "email_verifications_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "email_verifications_normalized" CHECK ("email_verifications"."email" = lower(btrim("email_verifications"."email")) AND length("email_verifications"."email") BETWEEN 3 AND 254),
	CONSTRAINT "email_verifications_failures" CHECK ("email_verifications"."failures" BETWEEN 0 AND 5),
	CONSTRAINT "email_verifications_hash" CHECK ("email_verifications"."token_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "recovery_emails" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"verified_at" timestamp with time zone NOT NULL,
	CONSTRAINT "recovery_emails_email_unique" UNIQUE("email"),
	CONSTRAINT "recovery_emails_normalized" CHECK ("recovery_emails"."email" = lower(btrim("recovery_emails"."email")) AND length("recovery_emails"."email") BETWEEN 3 AND 254)
);
--> statement-breakpoint
ALTER TABLE "email_verifications" ADD CONSTRAINT "email_verifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recovery_emails" ADD CONSTRAINT "recovery_emails_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "email_verifications_user_created_idx" ON "email_verifications" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "email_verifications_email_created_idx" ON "email_verifications" USING btree ("email","created_at");--> statement-breakpoint
CREATE INDEX "email_verifications_ip_created_idx" ON "email_verifications" USING btree ("ip_hash","created_at");