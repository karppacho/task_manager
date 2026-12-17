CREATE TABLE "chat_members" (
	"chat_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"added_by" uuid,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	CONSTRAINT "chat_members_chat_id_user_id_pk" PRIMARY KEY("chat_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "chats" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"title" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"deleted_by" uuid,
	"direct_key" text,
	CONSTRAINT "chats_direct_key_unique" UNIQUE("direct_key"),
	CONSTRAINT "chats_title_by_kind" CHECK ((kind = 'group') = (title IS NOT NULL) AND (title IS NULL OR length(btrim(title)) > 0)),
	CONSTRAINT "chats_direct_key_by_kind" CHECK ((kind = 'direct') = (direct_key IS NOT NULL)),
	CONSTRAINT "chats_direct_stays_open" CHECK (kind = 'group' OR (closed_at IS NULL AND deleted_at IS NULL)),
	CONSTRAINT "chats_deleted_by_consistent" CHECK ((deleted_at IS NULL) = (deleted_by IS NULL))
);
--> statement-breakpoint
CREATE TABLE "colleague_poll_tally" (
	"poll_id" uuid NOT NULL,
	"candidate_id" uuid NOT NULL,
	"votes" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "colleague_poll_tally_poll_id_candidate_id_pk" PRIMARY KEY("poll_id","candidate_id"),
	CONSTRAINT "colleague_poll_tally_votes_non_negative" CHECK (votes >= 0)
);
--> statement-breakpoint
CREATE TABLE "colleague_poll_voters" (
	"poll_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	CONSTRAINT "colleague_poll_voters_poll_id_user_id_pk" PRIMARY KEY("poll_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "colleague_polls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"week_from" date NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	"winner_id" uuid,
	CONSTRAINT "colleague_polls_week_from_unique" UNIQUE("week_from"),
	CONSTRAINT "colleague_polls_winner_when_closed" CHECK (winner_id IS NULL OR closed_at IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "attachments" DROP CONSTRAINT "attachments_exactly_one_owner";--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "chat_key" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "chat_id" uuid;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "chat_id" uuid;--> statement-breakpoint
ALTER TABLE "chat_members" ADD CONSTRAINT "chat_members_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chats"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_members" ADD CONSTRAINT "chat_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_members" ADD CONSTRAINT "chat_members_added_by_users_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chats" ADD CONSTRAINT "chats_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chats" ADD CONSTRAINT "chats_deleted_by_users_id_fk" FOREIGN KEY ("deleted_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "colleague_poll_tally" ADD CONSTRAINT "colleague_poll_tally_poll_id_colleague_polls_id_fk" FOREIGN KEY ("poll_id") REFERENCES "public"."colleague_polls"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "colleague_poll_tally" ADD CONSTRAINT "colleague_poll_tally_candidate_id_users_id_fk" FOREIGN KEY ("candidate_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "colleague_poll_voters" ADD CONSTRAINT "colleague_poll_voters_poll_id_colleague_polls_id_fk" FOREIGN KEY ("poll_id") REFERENCES "public"."colleague_polls"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "colleague_poll_voters" ADD CONSTRAINT "colleague_poll_voters_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "colleague_polls" ADD CONSTRAINT "colleague_polls_winner_id_users_id_fk" FOREIGN KEY ("winner_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chat_members_user_idx" ON "chat_members" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chats"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chats"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attachments_unsent_idx" ON "attachments" USING btree ("created_at") WHERE message_id IS NULL AND chat_key IS NOT NULL;--> statement-breakpoint
CREATE INDEX "messages_chat_created_idx" ON "messages" USING btree ("chat_id","created_at");--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_one_owner" CHECK ((task_id IS NOT NULL AND message_id IS NULL AND chat_key IS NULL) OR (task_id IS NULL AND (message_id IS NOT NULL OR chat_key IS NOT NULL)));--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_one_chat" CHECK (num_nonnulls(task_id, chat_id) <= 1);